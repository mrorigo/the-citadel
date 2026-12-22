import { logger } from "../core/logger";
import { type PearlStatus, PearlStatusSchema, type PearlsClient } from "../core/pearls";
import type { Conductor } from "../services/conductor";
import { type CreateGoalRequest, GoalRunner } from "../services/goal-runner";
import type { WorkflowEngine } from "../services/workflow-engine";
import { AskDecisionInputSchema, requestHumanDecision } from "../tools/decision";

export interface SisyphusMcpDeps {
	conductor: Conductor;
	pearls: PearlsClient;
	workflowEngine: WorkflowEngine;
}

interface JsonRpcRequest {
	jsonrpc: "2.0";
	id?: string | number | null;
	method: string;
	params?: Record<string, unknown>;
}

const MCP_TOOLS = [
	{
		name: "list_tickets",
		description: "List tickets (Pearls) on the Sisyphus board, optionally filtered by status.",
		inputSchema: {
			type: "object",
			properties: {
				status: {
					type: "string",
					enum: ["open", "in_progress", "needs_human", "verify", "review", "done"],
				},
			},
		},
	},
	{
		name: "get_ticket",
		description: "Get full details, context, comments, and pending decision for a ticket.",
		inputSchema: {
			type: "object",
			required: ["pearlId"],
			properties: {
				pearlId: { type: "string" },
			},
		},
	},
	{
		name: "create_ticket",
		description: "Instantiate a new Molecule (workflow) from a Citadel Formula.",
		inputSchema: {
			type: "object",
			required: ["formula"],
			properties: {
				formula: { type: "string" },
				vars: { type: "object", additionalProperties: { type: "string" } },
			},
		},
	},
	{
		name: "ask_decision",
		description:
			"Pause the ticket and present a structured multiple-choice Decision Card to the human.",
		inputSchema: {
			type: "object",
			required: ["pearlId", "question", "options"],
			properties: {
				pearlId: { type: "string" },
				question: { type: "string" },
				options: {
					type: "array",
					minItems: 2,
					items: {
						type: "object",
						required: ["id", "label"],
						properties: {
							id: { type: "string" },
							label: { type: "string" },
							rationale: { type: "string" },
							recommended: { type: "boolean" },
						},
					},
				},
				context_refs: { type: "array", items: { type: "string" } },
			},
		},
	},
	{
		name: "submit_work",
		description: "Submit completed work for a ticket, moving it to verify.",
		inputSchema: {
			type: "object",
			required: ["pearlId", "summary"],
			properties: {
				pearlId: { type: "string" },
				summary: { type: "string" },
				output: {},
			},
		},
	},
	{
		name: "approve_ticket",
		description: "Approve a ticket in verify/review, transitioning it to done.",
		inputSchema: {
			type: "object",
			required: ["pearlId"],
			properties: {
				pearlId: { type: "string" },
				note: { type: "string" },
			},
		},
	},
	{
		name: "create_goal",
		description: "Create a Goal Run grouping multiple tickets with optional dependsOn links.",
		inputSchema: {
			type: "object",
			required: ["title", "tickets"],
			properties: {
				title: { type: "string" },
				description: { type: "string" },
				tickets: {
					type: "array",
					minItems: 1,
					items: {
						type: "object",
						required: ["key"],
						properties: {
							key: { type: "string" },
							title: { type: "string" },
							formula: { type: "string" },
							vars: { type: "object", additionalProperties: { type: "string" } },
							dependsOn: { type: "array", items: { type: "string" } },
						},
					},
				},
			},
		},
	},
];

export class SisyphusMcpHandler {
	private deps: SisyphusMcpDeps;

	constructor(deps: SisyphusMcpDeps) {
		this.deps = deps;
	}

	private ok(id: string | number | null | undefined, result: unknown) {
		return { jsonrpc: "2.0" as const, id: id ?? null, result };
	}

	private err(id: string | number | null | undefined, code: number, message: string) {
		return { jsonrpc: "2.0" as const, id: id ?? null, error: { code, message } };
	}

	async handle(rpc: JsonRpcRequest): Promise<Record<string, unknown>> {
		try {
			switch (rpc.method) {
				case "initialize":
					return this.ok(rpc.id, {
						protocolVersion: "2025-03-26",
						serverInfo: { name: "sisyphus-citadel", version: "0.13.0" },
						capabilities: { tools: {} },
					});

				case "notifications/initialized":
					return this.ok(rpc.id, {});

				case "tools/list":
					return this.ok(rpc.id, { tools: MCP_TOOLS });

				case "tools/call": {
					const name = rpc.params?.name as string;
					const args = (rpc.params?.arguments || {}) as Record<string, unknown>;
					const data = await this.callTool(name, args);
					return this.ok(rpc.id, {
						content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
					});
				}

				default:
					return this.err(rpc.id, -32601, `Method not found: ${rpc.method}`);
			}
		} catch (error: unknown) {
			const msg = error instanceof Error ? error.message : String(error);
			logger.error(`[SisyphusMCP] Error handling ${rpc.method}:`, error);
			return this.err(rpc.id, -32000, msg);
		}
	}

	private async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
		const { pearls, conductor, workflowEngine } = this.deps;

		switch (name) {
			case "list_tickets": {
				const statusArg = args.status as string | undefined;
				if (statusArg) {
					const parsed = PearlStatusSchema.parse(statusArg) as PearlStatus;
					return { tickets: await pearls.list(parsed) };
				}
				return { tickets: await pearls.getAll() };
			}

			case "get_ticket": {
				const pearlId = String(args.pearlId);
				const pearl = await pearls.get(pearlId);
				const comments = await pearls.listComments(pearlId).catch(() => []);
				return { pearl, comments };
			}

			case "create_ticket": {
				const formula = String(args.formula);
				const vars = (args.vars as Record<string, string>) || {};
				await workflowEngine.init();
				const moleculeId = await workflowEngine.instantiateFormula(formula, vars);
				conductor.emitEvent("pearl:updated", { pearlId: moleculeId, formula });
				return { moleculeId };
			}

			case "ask_decision": {
				const pearlId = String(args.pearlId);
				const parsed = AskDecisionInputSchema.parse(args);
				return requestHumanDecision(pearlId, parsed, pearls, (id, decision) => {
					conductor.emitEvent("decision:requested", { pearlId: id, decision });
				});
			}

			case "submit_work": {
				const pearlId = String(args.pearlId);
				const summary = String(args.summary || "Work submitted via MCP");
				const output = args.output !== undefined ? args.output : { summary };
				const updated = await pearls.update(pearlId, {
					status: "verify",
					output,
				});
				await pearls.addComment(pearlId, `Work submitted: ${summary}`);
				conductor.emitEvent("pearl:updated", { pearlId, pearl: updated });
				return { status: "verify", pearl: updated };
			}

			case "approve_ticket": {
				const pearlId = String(args.pearlId);
				const note = String(args.note || "Approved via MCP");
				const updated = await pearls.update(pearlId, {
					status: "done",
					acceptance_test: note,
				});
				await pearls.addComment(pearlId, `Approved: ${note}`);
				conductor.emitEvent("pearl:updated", { pearlId, pearl: updated });
				return { status: "done", pearl: updated };
			}

			case "create_goal": {
				const runner = new GoalRunner(pearls, workflowEngine);
				const created = await runner.createGoal(args as unknown as CreateGoalRequest);
				conductor.emitEvent("pearl:updated", { pearlId: created.goalId });
				return created;
			}

			default:
				throw new Error(`Unknown MCP tool: ${name}`);
		}
	}
}
