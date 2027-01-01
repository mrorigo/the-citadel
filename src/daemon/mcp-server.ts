import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { getConfig } from "../config";
import { evaluateAutonomyPolicy } from "../core/autonomy";
import { BrainIndex } from "../core/brain";
import { getFormulaRegistry } from "../core/formula";
import { logger } from "../core/logger";
import { ProofCache, type RequiredProofSpec } from "../core/proof-cache";
import { type PearlStatus, PearlStatusSchema, type PearlsClient } from "../core/pearls";
import { validateSubmissionEvidence } from "../core/submission-evidence";
import {
	getLatestTriageEntry,
	shouldRouteToTriage,
	type TriageHistoryEntry,
} from "../core/triage";
import type { Conductor } from "../services/conductor";
import { defaultGetChangedFiles } from "../services/github-watcher";
import { type CreateGoalRequest, GoalRunner } from "../services/goal-runner";
import type { WorkflowEngine } from "../services/workflow-engine";
import type { WorktreeManager } from "../services/worktree-manager";
import { AskDecisionInputSchema, requestHumanDecision } from "../tools/decision";
import {
	MCP_RESOURCES,
	type McpClientMode,
	OPERATOR_GUIDE_MARKDOWN,
	OPERATOR_INSTRUCTIONS,
	SUPPORTED_MCP_VERSIONS,
	TOOL_OUTPUT_SCHEMAS,
	WORKSPACE_SCOPED_TOOLS,
	getToolAnnotations,
	isToolAllowedInMode,
	negotiateProtocolVersion,
} from "./mcp-resources";
import { resolveInboundDecision } from "./routes/chatops";
import type { RunnerHub } from "./runner-hub";
import type { WorkspaceManager } from "./workspace-manager";

export interface CitadelMcpDeps {
	conductor: Conductor;
	pearls: PearlsClient;
	workflowEngine: WorkflowEngine;
	worktrees?: WorktreeManager;
	getWorktrees?: () => WorktreeManager | undefined;
	getBrainRootDir?: () => string;
	workspaceManager?: WorkspaceManager;
	runnerHub?: RunnerHub;
	getActiveWorkspaceId?: () => string | null;
	selectWorkspace?: (projectId: string) => Promise<void>;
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
		description: "List tickets (Pearls) on the Citadel board, optionally filtered by status.",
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
		name: "list_formulas",
		description: "List available Citadel workflow formulas and their required variables.",
		inputSchema: {
			type: "object",
			properties: {},
		},
	},
	{
		name: "instantiate_formula",
		description: "Compile a Citadel Formula into a Molecule (task graph of Pearls).",
		inputSchema: {
			type: "object",
			required: ["formula"],
			properties: {
				formula: { type: "string" },
				vars: { type: "object", additionalProperties: { type: "string" } },
				parentContextId: { type: "string" },
			},
		},
	},
	{
		name: "create_ticket",
		description: "Create a standalone atomic Pearl ticket (without a formula).",
		inputSchema: {
			type: "object",
			required: ["title"],
			properties: {
				title: { type: "string" },
				description: { type: "string" },
				priority: { type: "number", minimum: 0, maximum: 4 },
				labels: { type: "array", items: { type: "string" } },
				runtime: { type: "string", enum: ["ai-sdk", "acp", "docker-sandbox", "remote"] },
				acpPreset: { type: "string", enum: ["claude-code", "codex", "gemini", "opencode", "ollama-opencode"] },
				model: { type: "string" },
				proofs: {
					type: "array",
					description: "Optional required acceptance/proof contracts validated before approval.",
					items: {
						type: "object",
						required: ["kind", "label"],
						properties: {
							kind: { type: "string", enum: ["command", "file", "pr", "manual"] },
							label: { type: "string" },
							command: { type: "string" },
							path: { type: "string" },
							required: { type: "boolean" },
						},
					},
				},
			},
		},
	},
	{
		name: "delegate_task",
		description: "Create a blocking child Pearl subtask under a parent Pearl.",
		inputSchema: {
			type: "object",
			required: ["parentPearlId", "title"],
			properties: {
				parentPearlId: { type: "string" },
				title: { type: "string" },
				description: { type: "string" },
				priority: { type: "number", minimum: 0, maximum: 4 },
				assignee: { type: "string" },
				labels: { type: "array", items: { type: "string" } },
			},
		},
	},
	{
		name: "report_progress",
		description: "Record a progress update comment on a ticket.",
		inputSchema: {
			type: "object",
			required: ["pearlId", "message"],
			properties: {
				pearlId: { type: "string" },
				message: { type: "string" },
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
				noChangesRequired: {
					type: "boolean",
					description: "Set true only if no file edits are genuinely needed (requires detailed summary).",
				},
			},
		},
	},
	{
		name: "fail_work",
		description: "Mark a ticket as failed when it cannot be completed, recording the reason.",
		inputSchema: {
			type: "object",
			required: ["pearlId", "reason"],
			properties: {
				pearlId: { type: "string" },
				reason: { type: "string" },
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
		name: "approve_work",
		description: "Approve verified work for a ticket, transitioning it to done.",
		inputSchema: {
			type: "object",
			required: ["pearlId"],
			properties: {
				pearlId: { type: "string" },
				acceptance_test: { type: "string" },
				note: { type: "string" },
			},
		},
	},
	{
		name: "reject_work",
		description: "Reject submitted work in verify, returning the ticket to open with feedback.",
		inputSchema: {
			type: "object",
			required: ["pearlId", "feedback"],
			properties: {
				pearlId: { type: "string" },
				feedback: { type: "string" },
			},
		},
	},
	{
		name: "resolve_triage",
		description:
			"Complete a read-only Architect Triage pass on a blocked/rejected ticket: either reopen it for the worker with concrete guidance or escalate to human review with a plain-language diagnosis.",
		inputSchema: {
			type: "object",
			required: ["pearlId", "decision", "diagnosis"],
			properties: {
				pearlId: { type: "string" },
				decision: {
					type: "string",
					enum: ["reopen_with_guidance", "escalate_human"],
				},
				diagnosis: {
					type: "string",
					description: "Plain-language root cause diagnosis from inspecting the code, diff, and spec.",
				},
				guidance: {
					type: "string",
					description:
						"Concrete file-and-line instructions for the worker (required when decision is 'reopen_with_guidance').",
				},
				addAffectedFiles: {
					type: "array",
					items: { type: "string" },
					description:
						"Optional additional relative file paths to append to affected_files if the worker needed to touch another module/crate.",
				},
				humanQuestion: {
					type: "string",
					description:
						"Optional plain-language question for the human operator (when decision is 'escalate_human').",
				},
				humanOptions: {
					type: "array",
					description: "Optional tailored decision options for the human operator.",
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
				isolation: { type: "string", enum: ["worktree", "none"] },
				autonomyPreset: {
					type: "string",
					enum: ["strict-review", "trusted-local", "lights-out-safe", "remote-worker-sandboxed"],
				},
				appendIntegrateStep: { type: "boolean" },
				tickets: {
					type: "array",
					minItems: 1,
					items: {
						type: "object",
						required: ["key"],
						properties: {
							key: { type: "string" },
							title: { type: "string" },
							description: { type: "string" },
							formula: { type: "string" },
							assignee: { type: "string" },
							labels: { type: "array", items: { type: "string" } },
							vars: { type: "object", additionalProperties: { type: "string" } },
							dependsOn: { type: "array", items: { type: "string" } },
							affectedFiles: { type: "array", items: { type: "string" } },
							proofs: {
								type: "array",
								items: {
									type: "object",
									required: ["kind", "label"],
									properties: {
										kind: { type: "string", enum: ["command", "file", "pr", "manual"] },
										label: { type: "string" },
										command: { type: "string" },
										path: { type: "string" },
										required: { type: "boolean" },
									},
								},
							},
						},
					},
				},
			},
		},
	},
	{
		name: "record_proof",
		description: "Record a structured proof/acceptance artifact for a ticket (e.g. test command output, PR link, manual check).",
		inputSchema: {
			type: "object",
			properties: {
				pearlId: { type: "string" },
				kind: { type: "string", enum: ["command", "file", "pr", "manual"] },
				label: { type: "string" },
				status: { type: "string", enum: ["pass", "fail"] },
				command: { type: "string" },
				output: { type: "string" },
				url: { type: "string" },
			},
			required: ["pearlId", "kind", "label", "status"],
		},
	},
	{
		name: "list_workspaces",
		description: "List all registered workspaces with live running status, active tickets, and pending decision counts.",
		inputSchema: { type: "object", properties: {} },
	},
	{
		name: "control_workspace",
		description: "Start, stop, or select a workspace by ID or name without stopping other running workspaces.",
		inputSchema: {
			type: "object",
			properties: {
				workspace: { type: "string", description: "Workspace ID or name" },
				action: { type: "string", enum: ["start", "stop", "select"] },
			},
			required: ["workspace", "action"],
		},
	},
	{
		name: "get_factory_status",
		description: "Get a cross-workspace factory rollup: all workspaces, pending decisions, live telemetry, and connected remote runners.",
		inputSchema: { type: "object", properties: {} },
	},
	{
		name: "resolve_decision",
		description: "Resolve a pending human Decision Card on a pearl (canonically updates context, adds audit comment, and resumes).",
		inputSchema: {
			type: "object",
			properties: {
				pearlId: { type: "string" },
				optionId: { type: "string" },
				freeText: { type: "string" },
				workspace: { type: "string", description: "Optional workspace ID or name" },
			},
			required: ["pearlId"],
		},
	},
	{
		name: "search_activity",
		description: "Full-text search (FTS5) across a pearl's durable redacted activity & tool history.",
		inputSchema: {
			type: "object",
			properties: {
				pearlId: { type: "string" },
				query: { type: "string" },
				kind: { type: "string" },
				limit: { type: "number" },
				workspace: { type: "string", description: "Optional workspace ID or name" },
			},
			required: ["pearlId"],
		},
	},
	{
		name: "get_goal",
		description: "Inspect a goal's DAG status: child tickets, dependency blockers, ready vs blocked nodes, and what each blocked ticket is waiting on.",
		inputSchema: {
			type: "object",
			properties: {
				goalId: { type: "string", description: "Goal pearl ID (omit to list all goals)" },
			},
		},
	},
	{
		name: "control_ticket",
		description: "Intervene on a specific pearl: requeue (resume), handover (fresh session with recap), or reset (clear tickets & session).",
		inputSchema: {
			type: "object",
			required: ["pearlId", "action"],
			properties: {
				pearlId: { type: "string" },
				action: { type: "string", enum: ["requeue", "handover", "reset"] },
				note: { type: "string", description: "Optional operator note for handover or requeue" },
			},
		},
	},
	{
		name: "list_runners",
		description: "List all connected remote runners, their tags, capabilities, and available job slots.",
		inputSchema: { type: "object", properties: {} },
	},
	{
		name: "integrate_worktree",
		description:
			"Integrate a ticket's isolated Git worktree by landing locally (rebase + fast-forward/squash) or pushing and opening a GitHub PR. Enforces autonomy fences and escalates rebase conflicts via needs_human.",
		inputSchema: {
			type: "object",
			required: ["pearlId"],
			properties: {
				pearlId: { type: "string" },
				mode: {
					type: "string",
					enum: ["auto", "local", "pr"],
					description: "auto picks 'pr' when a Git remote exists, otherwise 'local'.",
				},
				strategy: {
					type: "string",
					enum: ["ff-only", "squash"],
					description: "Merge strategy for local landing (default: ff-only).",
				},
				baseBranch: { type: "string" },
				title: { type: "string" },
				body: { type: "string" },
				draft: { type: "boolean" },
				cleanup: { type: "boolean" },
			},
		},
	},
];

export class CitadelMcpHandler {
	private deps: CitadelMcpDeps;

	constructor(deps: CitadelMcpDeps) {
		this.deps = deps;
	}

	private ok(id: string | number | null | undefined, result: unknown) {
		return { jsonrpc: "2.0" as const, id: id ?? null, result };
	}

	private err(id: string | number | null | undefined, code: number, message: string) {
		return { jsonrpc: "2.0" as const, id: id ?? null, error: { code, message } };
	}

	async handle(
		rpc: JsonRpcRequest,
		defaultWorkspace?: string | null,
		mode: McpClientMode = "operator",
	): Promise<Record<string, unknown>> {
		try {
			switch (rpc.method) {
				case "server/discover":
					return this.ok(rpc.id, {
						protocolVersions: [...SUPPORTED_MCP_VERSIONS],
						serverInfo: { name: "citadel", version: "0.17.0" },
						capabilities: mode === "operator" ? { tools: {}, resources: {} } : { tools: {} },
						...(mode === "operator" ? { instructions: OPERATOR_INSTRUCTIONS } : {}),
					});

				case "initialize": {
					const negotiated = negotiateProtocolVersion(rpc.params?.protocolVersion);
					return this.ok(rpc.id, {
						protocolVersion: negotiated,
						serverInfo: { name: "citadel", version: "0.17.0" },
						capabilities: mode === "operator" ? { tools: {}, resources: {} } : { tools: {} },
						...(mode === "operator" ? { instructions: OPERATOR_INSTRUCTIONS } : {}),
					});
				}

				case "notifications/initialized":
					return this.ok(rpc.id, {});

				case "tools/list":
					return this.ok(rpc.id, {
						tools: MCP_TOOLS.filter((t) => isToolAllowedInMode(t.name, mode)).map((t) => {
							const schema = t.inputSchema as {
								type: string;
								properties?: Record<string, unknown>;
								required?: string[];
							};
							const enrichedSchema =
								mode === "operator" && WORKSPACE_SCOPED_TOOLS.has(t.name)
									? {
											...schema,
											properties: {
												...(schema.properties || {}),
												workspace: {
													type: "string",
													description: "Optional workspace ID or name (defaults to active workspace)",
												},
											},
										}
									: schema;
							return {
								...t,
								inputSchema: enrichedSchema,
								annotations: getToolAnnotations(t.name),
								...(TOOL_OUTPUT_SCHEMAS[t.name]
									? { outputSchema: TOOL_OUTPUT_SCHEMAS[t.name] }
									: {}),
							};
						}),
					});

				case "resources/list":
					return this.ok(rpc.id, { resources: mode === "operator" ? MCP_RESOURCES : [] });

				case "resources/read": {
					if (mode !== "operator") {
						return this.err(rpc.id, -32003, "Resources are only available in operator mode");
					}
					const uri = String(rpc.params?.uri || "");
					if (uri === "citadel://guide/operator") {
						return this.ok(rpc.id, {
							contents: [
								{
									uri,
									mimeType: "text/markdown",
									text: OPERATOR_GUIDE_MARKDOWN,
								},
							],
						});
					}
					if (uri === "citadel://factory/status") {
						const status = await this.callTool("get_factory_status", {});
						return this.ok(rpc.id, {
							contents: [
								{
									uri,
									mimeType: "application/json",
									text: JSON.stringify(status, null, 2),
								},
							],
						});
					}
					return this.err(rpc.id, -32002, `Resource not found: ${uri}`);
				}

				case "tools/call": {
					const name = rpc.params?.name as string;
					if (!isToolAllowedInMode(name, mode)) {
						return this.err(
							rpc.id,
							-32003,
							`Tool '${name}' is not permitted in '${mode}' MCP mode`,
						);
					}
					const args = (rpc.params?.arguments || {}) as Record<string, unknown>;
					const wsHint = (args.workspace as string | undefined) || defaultWorkspace || undefined;
					const data = await this.callTool(name, args, wsHint);
					return this.ok(rpc.id, {
						content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
						structuredContent: data,
					});
				}

				default:
					return this.err(rpc.id, -32601, `Method not found: ${rpc.method}`);
			}
		} catch (error: unknown) {
			const msg = error instanceof Error ? error.message : String(error);
			logger.error(`[CitadelMCP] Error handling ${rpc.method}:`, error);
			return this.err(rpc.id, -32000, msg);
		}
	}

	private async resolveScopedDeps(workspaceHint?: string): Promise<{
		conductor: Conductor;
		pearls: PearlsClient;
		workflowEngine: WorkflowEngine;
		worktrees?: WorktreeManager;
		brainRootDir?: string;
	}> {
		if (workspaceHint && this.deps.workspaceManager) {
			const resolvedId = this.deps.workspaceManager.resolveId(workspaceHint);
			if (!resolvedId) {
				throw new Error(`Workspace not found: ${workspaceHint}`);
			}
			const ctx = await this.deps.workspaceManager.getOrLoad(resolvedId);
			return {
				conductor: ctx.conductor,
				pearls: ctx.pearls,
				workflowEngine: ctx.workflowEngine,
				worktrees: ctx.worktrees,
				brainRootDir: ctx.brainRootDir,
			};
		}
		return {
			conductor: this.deps.conductor,
			pearls: this.deps.pearls,
			workflowEngine: this.deps.workflowEngine,
			worktrees: this.deps.getWorktrees?.() ?? this.deps.worktrees,
			brainRootDir: this.deps.getBrainRootDir?.(),
		};
	}

	private async callTool(
		name: string,
		args: Record<string, unknown>,
		workspaceHint?: string,
	): Promise<unknown> {
		if (name === "list_workspaces") {
			const summaries = this.deps.workspaceManager
				? await this.deps.workspaceManager.listSummaries()
				: [];
			return {
				activeWorkspaceId: this.deps.getActiveWorkspaceId?.() ?? null,
				workspaces: summaries,
			};
		}
		if (name === "control_workspace") {
			const wm = this.deps.workspaceManager;
			if (!wm) throw new Error("WorkspaceManager not available");
			const target = wm.resolveId(String(args.workspace || ""));
			if (!target) throw new Error(`Workspace not found: ${String(args.workspace || "")}`);
			const action = String(args.action || "");
			if (action === "start") {
				const ctx = await wm.startWorkspace(target);
				return { workspaceId: target, running: ctx.conductor.getStatus().running };
			}
			if (action === "stop") {
				await wm.stopWorkspace(target);
				return { workspaceId: target, running: false };
			}
			if (action === "select") {
				await this.deps.selectWorkspace?.(target);
				return { workspaceId: target, selected: true };
			}
			throw new Error(`Invalid action: ${action}`);
		}
		if (name === "list_runners") {
			const runners = this.deps.runnerHub ? this.deps.runnerHub.listRunners() : [];
			return { online: runners.length, runners };
		}
		if (name === "get_factory_status") {
			const workspaces = this.deps.workspaceManager
				? await this.deps.workspaceManager.listSummaries()
				: [];
			const telemetry: Record<string, unknown> = {};
			const costByWorkspace: Record<string, unknown> = {};
			if (this.deps.workspaceManager) {
				for (const ctx of this.deps.workspaceManager.getAllLoaded()) {
					telemetry[ctx.projectId] = ctx.conductor.getAllTelemetry();
					costByWorkspace[ctx.projectId] = ctx.conductor.getCostMetrics().workspace;
				}
			}
			const runners = this.deps.runnerHub ? this.deps.runnerHub.listRunners() : [];
			return {
				activeWorkspaceId: this.deps.getActiveWorkspaceId?.() ?? null,
				workspaces,
				telemetry,
				costByWorkspace,
				runners: { online: runners.length, list: runners },
			};
		}

		const scoped = await this.resolveScopedDeps(workspaceHint);
		const { pearls, conductor, workflowEngine, worktrees, brainRootDir } = scoped;

		if (name === "resolve_decision") {
			const pearlId = String(args.pearlId || "");
			return resolveInboundDecision(pearls, conductor, {
				pearlId,
				optionId: args.optionId ? String(args.optionId) : undefined,
				freeText: args.freeText ? String(args.freeText) : undefined,
				resolvedBy: "mcp-operator",
				channel: "mcp",
			});
		}
		if (name === "search_activity") {
			const pearlId = String(args.pearlId || "");
			const store = conductor.getActivityStore();
			const events = store
				? store.list(pearlId, {
						q: args.query ? String(args.query) : undefined,
						kind: args.kind ? String(args.kind) : undefined,
						limit: typeof args.limit === "number" ? args.limit : 100,
					})
				: [];
			return { pearlId, count: events.length, events };
		}

		if (name === "get_goal") {
			const goalRunner = new GoalRunner(pearls, workflowEngine);
			const allGoals = await goalRunner.listGoals();
			const goalId = args.goalId ? String(args.goalId) : undefined;
			const selected = goalId ? allGoals.filter((g) => g.goal.id === goalId) : allGoals;
			if (goalId && selected.length === 0) {
				throw new Error(`Goal not found: ${goalId}`);
			}
			const enriched = selected.map((g) => {
				const doneIds = new Set(g.tickets.filter((t) => t.status === "done").map((t) => t.id));
				const nodes = g.tickets.map((t) => {
					const openBlockers = (t.blockers || []).filter((b) => !doneIds.has(b));
					const waitingOn =
						t.status === "needs_human"
							? "decision"
							: openBlockers.length > 0
								? "blocker"
								: t.status === "in_progress"
									? "running"
									: t.status === "verify" || t.status === "review"
										? "verification"
										: "none";
					return {
						id: t.id,
						title: t.title,
						status: t.status,
						blockers: t.blockers || [],
						openBlockers,
						ready: t.status === "open" && openBlockers.length === 0,
						waitingOn,
					};
				});
				return { goal: g.goal, stats: g.stats, nodes };
			});
			return goalId ? enriched[0] : { goals: enriched };
		}

		if (name === "control_ticket") {
			const pearlId = String(args.pearlId || "");
			const action = String(args.action || "");
			const note = args.note ? String(args.note) : undefined;
			const queue = conductor.getQueueInstance();
			if (action === "requeue") {
				queue.requeue(pearlId, note || "Requeued via MCP operator");
				await pearls.update(pearlId, { status: "open" });
				conductor.emitEvent("ticket:queued", { pearlId });
				return { pearlId, action, ok: true };
			}
			if (action === "handover") {
				conductor.getQueueInstance().clearSession(pearlId);
				const pearl = await pearls.get(pearlId);
				const comments = await pearls.listComments(pearlId).catch(() => []);
				const recentComments = comments
					.slice(-5)
					.map((c) => `- [${c.author}] ${c.content}`)
					.join("\n");
				const recapParts = [
					`Handover for ${pearl.id} (${pearl.title})`,
					note ? `Operator note: ${note}` : "",
					recentComments ? `Recent audit comments:\n${recentComments}` : "",
				].filter(Boolean);
				const ctxObj = { ...(pearl.context || {}), handover_recap: recapParts.join("\n\n") };
				await pearls.update(pearlId, { status: "open", context: ctxObj });
				queue.requeue(pearlId, "Handover via MCP operator");
				conductor.emitEvent("ticket:queued", { pearlId });
				return { pearlId, action, ok: true, recap: ctxObj.handover_recap };
			}
			if (action === "reset") {
				queue.resetPearl(pearlId);
				await pearls.update(pearlId, { status: "open" });
				conductor.emitEvent("pearl:updated", { pearlId });
				return { pearlId, action, ok: true };
			}
			throw new Error(`Invalid control_ticket action: ${action}`);
		}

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

			case "list_formulas": {
				await workflowEngine.init();
				const formulas = getFormulaRegistry().list().map((f) => ({
					formula: f.formula,
					description: f.description,
					isolation: f.isolation || "none",
					vars: f.vars || {},
					steps: f.steps.map((s) => ({ id: s.id, title: s.title, needs: s.needs || [] })),
				}));
				return { formulas };
			}

			case "instantiate_formula":
			case "create_ticket": {
				const title = String(args.title || "").trim();
				if (!title) throw new Error("Missing required field: title");
				const context: Record<string, unknown> = {};
				if (args.runtime || args.acpPreset || args.model) {
					context.runtime_override = {
						runtime: args.runtime,
						acpPreset: args.acpPreset,
						model: args.model,
					};
				}
				if (Array.isArray(args.proofs) && args.proofs.length > 0) {
					context.required_proofs = args.proofs;
				}
				const pearl = await pearls.create(title, {
					description: args.description ? String(args.description) : undefined,
					priority: typeof args.priority === "number" ? (args.priority as 0 | 1 | 2 | 3 | 4) : 2,
					labels: Array.isArray(args.labels) ? args.labels.map(String) : undefined,
					context: Object.keys(context).length > 0 ? context : undefined,
				});
				conductor.emitEvent("pearl:updated", { pearlId: pearl.id, pearl });
				return { pearl };
			}

			case "delegate_task": {
				const parentPearlId = String(args.parentPearlId);
				const title = String(args.title);
				const child = await pearls.create(title, {
					parent: parentPearlId,
					description: args.description ? String(args.description) : undefined,
					priority: (typeof args.priority === "number" ? args.priority : 2) as 0 | 1 | 2 | 3 | 4,
					assignee: args.assignee ? String(args.assignee) : undefined,
					labels: Array.isArray(args.labels) ? args.labels.map(String) : undefined,
				});
				await pearls.addDependency(parentPearlId, child.id);
				conductor.emitEvent("pearl:updated", { pearlId: child.id, pearl: child });
				return { childPearlId: child.id, pearl: child };
			}

			case "report_progress": {
				const pearlId = String(args.pearlId);
				const message = String(args.message);
				await pearls.addComment(pearlId, `[Progress] ${message}`);
				conductor.emitEvent("pearl:updated", { pearlId, progress: message });
				return { recorded: true, pearlId };
			}

			case "ask_decision": {
				const pearlId = String(args.pearlId);
				const parsed = AskDecisionInputSchema.parse(args);
				const res = await requestHumanDecision(pearlId, parsed, pearls, (id, decision) => {
					conductor.emitEvent("decision:requested", { pearlId: id, decision });
				});
				if (typeof conductor.pauseRunForDecision === "function") {
					conductor.pauseRunForDecision(pearlId);
				}
				return {
					...res,
					instruction:
						"Pearl is now paused in needs_human awaiting a human decision. End your turn immediately — do NOT sleep, poll, or call fail_work/submit_work.",
				};
			}

			case "submit_work": {
				const pearlId = String(args.pearlId);
				const summary = String(args.summary || "Work submitted via MCP");
				const output = args.output !== undefined ? args.output : { summary };
				const current = await pearls.get(pearlId);
				if (current.status === "needs_human") {
					throw new Error(
						`Cannot submit_work on ${pearlId}: pearl is paused in needs_human awaiting a human decision. End your turn and wait for human resolution.`,
					);
				}
				if (current.context?.triage_pending === true) {
					throw new Error(
						`Cannot submit_work on ${pearlId}: this is a read-only Architect Triage turn. Call resolve_triage instead.`,
					);
				}
				if (
					current.status === "open" &&
					Array.isArray(current.context?.triage_history) &&
					current.context.triage_history.length > 0
				) {
					throw new Error(
						`Cannot submit_work on ${pearlId}: pearl was just reopened by resolve_triage for the worker. End your turn now.`,
					);
				}
				const evidenceCheck = validateSubmissionEvidence(
					typeof conductor.getRunEvidence === "function"
						? conductor.getRunEvidence(pearlId)
						: undefined,
					{
						summary,
						output: args.output,
						noChangesRequired: Boolean(args.noChangesRequired),
					},
				);
				if (!evidenceCheck.ok) {
					throw new Error(evidenceCheck.reason || "Submission evidence check failed");
				}

				// Mechanically validate output against step output_schema if defined
				const outputSchema = current.context?.output_schema as
					| {
							type?: string;
							required?: string[];
							properties?: Record<
								string,
								{
									type?: string;
									minItems?: number;
									items?: { type?: string; required?: string[] };
								}
							>;
					  }
					| undefined;
				if (outputSchema && outputSchema.type === "object") {
					if (!output || typeof output !== "object" || Array.isArray(output)) {
						throw new Error(
							`Submitted output must be a JSON object matching output_schema (required fields: ${(outputSchema.required || []).join(", ")}).`,
						);
					}
					const outRec = output as Record<string, unknown>;
					const missingFields = (outputSchema.required || []).filter(
						(k) => outRec[k] === undefined || outRec[k] === null || outRec[k] === "",
					);
					if (missingFields.length > 0) {
						throw new Error(
							`Submitted output is missing required fields: ${missingFields.join(", ")}. Include them in submit_work({ pearlId, summary, output: { ... } }).`,
						);
					}
					if (outputSchema.properties) {
						for (const [propKey, propDef] of Object.entries(outputSchema.properties)) {
							const val = outRec[propKey];
							if (propDef.type === "array" && val !== undefined) {
								if (!Array.isArray(val)) {
									throw new Error(`Submitted output.${propKey} must be an array.`);
								}
								if (propDef.minItems && val.length < propDef.minItems) {
									throw new Error(
										`Submitted output.${propKey} must have at least ${propDef.minItems} item(s).`,
									);
								}
								if (propDef.items?.required?.length) {
									for (let idx = 0; idx < val.length; idx++) {
										const item = val[idx];
										if (!item || typeof item !== "object") {
											throw new Error(`Submitted output.${propKey}[${idx}] must be an object.`);
										}
										const itemRec = item as Record<string, unknown>;
										const missingItemKeys = propDef.items.required.filter(
											(rk) => itemRec[rk] === undefined || itemRec[rk] === null || itemRec[rk] === "",
										);
										if (missingItemKeys.length > 0) {
											throw new Error(
												`Submitted output.${propKey}[${idx}] is missing required field(s): ${missingItemKeys.join(", ")}.`,
											);
										}
									}
								}
							}
						}
					}
				}

				// F2: Validate `step:verify_phase` verdict/tickets contract before transitioning to verify
				if (current.labels?.includes("step:verify_phase") && output && typeof output === "object") {
					const outRec = output as Record<string, unknown>;
					const verdict = typeof outRec.verdict === "string" ? outRec.verdict.trim().toLowerCase() : "";
					const remTickets = Array.isArray(outRec.tickets) ? outRec.tickets : [];
					if (verdict !== "pass" && verdict !== "remediate") {
						throw new Error(
							`Phase Integration Audit output.verdict must be "pass" or "remediate" (got ${JSON.stringify(outRec.verdict)}).`,
						);
					}
					if (verdict === "remediate" && remTickets.length === 0) {
						throw new Error(
							`Phase Integration Audit with verdict "remediate" must include 1-3 concrete tickets in output.tickets.`,
						);
					}
					if (verdict === "pass" && remTickets.length > 0) {
						throw new Error(
							`Phase Integration Audit with verdict "pass" must have an empty output.tickets array (use verdict "remediate" to request remediation tickets).`,
						);
					}
				}

				// Resolve workspace for mechanical submission checks (affected_files + command proofs)
				const runEvForSubmit =
					typeof conductor.getRunEvidence === "function"
						? conductor.getRunEvidence(pearlId)
						: undefined;
				const wtMoleculeIdForSubmit =
					(typeof current.context?.worktree_molecule_id === "string" &&
						current.context.worktree_molecule_id) ||
					current.parent ||
					pearlId;
				const submitWorkspace =
					runEvForSubmit?.workspacePath ||
					worktrees?.getTaskSlot(pearlId)?.path ||
					worktrees?.get(wtMoleculeIdForSubmit)?.path ||
					brainRootDir;

				// Check that all explicit (non-glob) planned `affected_files` exist on disk before waking Gatekeeper
				const declaredAffected = Array.isArray(current.context?.affected_files)
					? (current.context.affected_files as unknown[]).filter(
							(f): f is string => typeof f === "string" && f.trim().length > 0,
						)
					: [];
				if (!args.noChangesRequired && declaredAffected.length > 0 && submitWorkspace) {
					const missingAffected = declaredAffected
						.map((f) => f.trim().replace(/^\.\//, ""))
						.filter(
							(rel) =>
								rel.length > 0 &&
								!rel.endsWith("/") &&
								!rel.includes("*") &&
								!rel.includes("?") &&
								!rel.includes("[") &&
								!isAbsolute(rel) &&
								!rel.startsWith(".."),
						)
						.filter((rel) => !existsSync(join(submitWorkspace, rel)));
					if (missingAffected.length > 0) {
						throw new Error(
							`Cannot submit_work on ${pearlId}: planned affected_files are missing on disk: ${missingAffected.join(", ")}. Create and test all planned target files, commit your changes, and call submit_work again.`,
						);
					}
				}

				// O1: Mechanically run required command proofs on submit_work with a clean-worktree tree-SHA cache.
				// Failures return immediately to the Worker without burning a Gatekeeper session; passes are
				// recorded as `citadel-mechanical` so the Gatekeeper can skip re-running identical commands.
				const reqProofs = Array.isArray(current.context?.required_proofs)
					? (current.context.required_proofs as RequiredProofSpec[])
					: [];
				const hasCommandProofs = reqProofs.some(
					(rp) =>
						rp.required !== false &&
						(rp.kind === "command" || !rp.kind) &&
						typeof rp.command === "string" &&
						rp.command.trim().length > 0,
				);
				let mergedProofs: Array<Record<string, unknown>> | undefined;
				let mechanicalSummaryComment: string | undefined;

				if (!args.noChangesRequired && hasCommandProofs && brainRootDir && submitWorkspace) {
					const proofCache = new ProofCache(brainRootDir);
					try {
						const proofRun = proofCache.runRequiredCommandProofs(submitWorkspace, reqProofs);
						const existingProofs = Array.isArray(current.context?.proofs)
							? [...(current.context.proofs as Array<Record<string, unknown>>)]
							: [];
						const summaryParts: string[] = [];
						for (const r of proofRun.results) {
							existingProofs.push({
								kind: "command",
								label: r.label,
								status: r.ok ? "pass" : "fail",
								command: r.command,
								output: r.output,
								recorded_by: "citadel-mechanical",
								recorded_at: new Date().toISOString(),
								tree_sha: r.treeSha,
								cached: r.cached,
								duration_ms: r.durationMs,
							});
							summaryParts.push(
								`${r.label} (${r.ok ? (r.cached ? "cached" : `${r.durationMs}ms`) : `FAIL exit ${r.exitCode}`})`,
							);
						}
						if (summaryParts.length > 0) {
							mechanicalSummaryComment = `Mechanical proofs [${proofRun.allPassed ? "PASS" : "FAIL"}]: ${summaryParts.join(" · ")}`;
						}
						mergedProofs = existingProofs;

						if (!proofRun.allPassed) {
							const failed = proofRun.results.find((r) => !r.ok)!;
							const updatedFail = await pearls.update(pearlId, {
								context: {
									...(current.context || {}),
									proofs: existingProofs,
								},
							});
							if (mechanicalSummaryComment) {
								await pearls.addComment(pearlId, mechanicalSummaryComment);
							}
							conductor.emitEvent("pearl:updated", { pearlId, pearl: updatedFail });
							throw new Error(
								`Mechanical proof failed before verification ("${failed.label}": \`${failed.command}\`, exit ${failed.exitCode}). Fix the failure, commit your changes, and call submit_work again.\n\n${failed.output}`,
							);
						}
					} finally {
						proofCache.close();
					}
				}

				if (current.status === "open") {
					await pearls.update(pearlId, { status: "in_progress" });
				}
				const prUrl =
					typeof output === "object" &&
					output !== null &&
					typeof (output as Record<string, unknown>).pr_url === "string"
						? ((output as Record<string, unknown>).pr_url as string).trim()
						: undefined;
				const nextStatus = prUrl ? "review" : "verify";
				const nextContext =
					prUrl || mergedProofs
						? {
								...(current.context || {}),
								...(prUrl ? { pr_url: prUrl } : {}),
								...(mergedProofs ? { proofs: mergedProofs } : {}),
							}
						: undefined;
				const updated = await pearls.update(pearlId, {
					status: nextStatus,
					output,
					...(nextContext ? { context: nextContext } : {}),
				});
				if (mechanicalSummaryComment) {
					await pearls.addComment(pearlId, mechanicalSummaryComment);
				}
				await pearls.addComment(
					pearlId,
					prUrl ? `Work submitted with PR ${prUrl}: ${summary}` : `Work submitted: ${summary}`,
				);
				conductor.emitEvent("pearl:updated", { pearlId, pearl: updated });
				return { status: nextStatus, pearl: updated };
			}

			case "integrate_worktree": {
				const pearlId = String(args.pearlId);
				if (!worktrees) {
					throw new Error("Worktree manager is not enabled in this workspace.");
				}
				const pearl = await pearls.get(pearlId);
				const moleculeId = pearl.parent || pearl.id;
				const status = worktrees.getIntegrationStatus(
					moleculeId,
					args.baseBranch ? String(args.baseBranch) : undefined,
				);
				if (!status) {
					throw new Error(`No active worktree found for pearl ${pearlId} (molecule ${moleculeId}).`);
				}
				const requestedMode = args.mode ? String(args.mode) : "auto";
				const mode: "local" | "pr" =
					requestedMode === "local" || requestedMode === "pr"
						? requestedMode
						: status.hasRemote
							? "pr"
							: "local";

				const lastDecision = pearl.context?.last_decision as { option_id?: string } | undefined;
				const priorDecisions = Array.isArray(pearl.context?.decisions)
					? (pearl.context.decisions as Array<{ option_id?: string }>)
					: [];
				const alreadyApprovedLand =
					lastDecision?.option_id === "approve_land" ||
					priorDecisions.some((d) => d?.option_id === "approve_land");
				if (lastDecision?.option_id === "keep_branch") {
					return {
						ok: true,
						mode: "kept",
						branch: status.branch,
						message: "Human chose to keep worktree branch for manual review without landing.",
					};
				}

				const changedFiles = defaultGetChangedFiles(pearl, worktrees);
				const overridePreset =
					typeof pearl.context?.autonomy_preset === "string"
						? pearl.context.autonomy_preset
						: undefined;
				const effective = conductor.getEffectivePolicy(overridePreset);
				const evalRes = evaluateAutonomyPolicy(
					changedFiles,
					{
						...effective.policy,
						autoMerge: true,
					},
					true,
				);
				if (!alreadyApprovedLand && !evalRes.canAutoMerge && evalRes.requiresHumanApproval) {
					const decision = await requestHumanDecision(
						pearlId,
						{
							question: `Integration of branch ${status.branch} requires human approval: ${evalRes.reason}`,
							context_refs: changedFiles.slice(0, 15),
							allow_free_text: true,
							options: [
								{ id: "approve_land", label: "Approve and land/open PR", recommended: true },
								{ id: "keep_branch", label: "Keep worktree branch for manual review", recommended: false },
							],
						},
						pearls,
						(id, dec) => conductor.emitEvent("decision:requested", { pearlId: id, decision: dec }),
					);
					conductor.pauseRunForDecision(pearlId);
					return {
						ok: false,
						escalated: true,
						reason: evalRes.reason,
						decision,
						message: `Escalated integration of ${status.branch} to human approval. STOP and end your turn now.`,
					};
				}

				if (mode === "local") {
					// I2: Mechanical clean-checkout verification before landing onto base branch,
					// catching worktree-local untracked dependency leaks (e.g. gitignored node_modules).
					const pearlCommands =
						pearl.context?.commands && typeof pearl.context.commands === "object"
							? (pearl.context.commands as Record<string, unknown>)
							: undefined;
					const cleanTestCmd =
						typeof pearlCommands?.test === "string" && pearlCommands.test.trim()
							? pearlCommands.test.trim()
							: undefined;
					if (cleanTestCmd && args.skipCleanVerify !== true) {
						const cleanCheck = worktrees.verifyBranchInCleanCheckout(
							status.branch,
							cleanTestCmd,
						);
						if (!cleanCheck.ok) {
							throw new Error(
								`Clean-checkout verification failed on ${status.branch} (\`${cleanTestCmd}\`, exit ${cleanCheck.exitCode}). This usually means tests depend on untracked/gitignored files only present in the worktree:\n\n${cleanCheck.output}`,
							);
						}
					}

					const result = worktrees.landLocal(moleculeId, {
						baseBranch: args.baseBranch ? String(args.baseBranch) : status.baseBranch,
						strategy: args.strategy === "squash" ? "squash" : "ff-only",
						commitMessage: args.title ? String(args.title) : `feat: ${pearl.title} [${pearl.id}]`,
						cleanup: args.cleanup !== false,
						fetch: false,
					});
					if (!result.ok) {
						if (result.conflicted) {
							const decision = await requestHumanDecision(
								pearlId,
								{
									question: `Rebase conflict while landing ${status.branch} onto ${result.baseBranch}.`,
									context_refs: result.conflictedFiles,
									allow_free_text: true,
									options: [
										{ id: "manual_rebase", label: "Resolve conflicts manually in worktree", recommended: true },
										{ id: "keep_branch", label: "Keep branch for manual review", recommended: false },
									],
								},
								pearls,
								(id, dec) => conductor.emitEvent("decision:requested", { pearlId: id, decision: dec }),
							);
							return {
								ok: false,
								escalated: true,
								conflicted: true,
								conflictedFiles: result.conflictedFiles,
								decision,
							};
						}
						throw new Error(result.error || "Local integration failed");
					}
					if (result.cleaned) {
						conductor.emitEvent("worktree:cleaned", { moleculeId });
					}
					if (pearl.status === "in_progress") {
						await pearls.update(pearlId, { status: "verify" });
					}
					const updated = await pearls.update(pearlId, {
						status: "done",
						acceptance_test: `Landed locally onto ${result.baseBranch} (${result.strategy}) at ${result.headSha?.slice(0, 8) || "HEAD"}`,
					});
					await pearls.addComment(
						pearlId,
						`Integrated branch \`${result.mergedBranch}\` locally onto \`${result.baseBranch}\` (${result.headSha?.slice(0, 8) || "HEAD"}).`,
					);
					conductor.emitEvent("pearl:updated", { pearlId, pearl: updated });
					if (pearl.parent) {
						const parent = await pearls.get(pearl.parent).catch(() => null);
						if (parent && parent.status !== "done") {
							await conductor.tryAutoCloseContainer(parent).catch(() => {});
						}
					}
					if (typeof conductor.completeTriageTurn === "function") {
						conductor.completeTriageTurn(pearlId);
					}
					return {
						...result,
						mode,
						status: "done",
						message:
							"Branch landed locally and ticket is now done. STOP and end your turn now — do NOT call submit_work.",
					};
				}

				const prResult = worktrees.openPullRequest(moleculeId, {
					title: args.title ? String(args.title) : pearl.title,
					body: args.body ? String(args.body) : pearl.description,
					baseBranch: args.baseBranch ? String(args.baseBranch) : status.baseBranch,
					draft: Boolean(args.draft),
					rebaseFirst: true,
				});
				if (!prResult.ok) {
					if (prResult.conflicted) {
						const decision = await requestHumanDecision(
							pearlId,
							{
								question: `Rebase conflict while preparing PR for ${status.branch} onto ${prResult.baseBranch}.`,
								context_refs: prResult.conflictedFiles,
								allow_free_text: true,
								options: [
									{ id: "manual_rebase", label: "Resolve conflicts manually in worktree", recommended: true },
									{ id: "keep_branch", label: "Keep branch for manual review", recommended: false },
								],
							},
							pearls,
							(id, dec) => conductor.emitEvent("decision:requested", { pearlId: id, decision: dec }),
						);
						return {
							ok: false,
							escalated: true,
							conflicted: true,
							conflictedFiles: prResult.conflictedFiles,
							decision,
						};
					}
					throw new Error(prResult.error || "Failed to open pull request");
				}
				const updated = await pearls.update(pearlId, {
					status: pearl.status === "done" ? "done" : "review",
					context: {
						...(pearl.context || {}),
						pr_url: prResult.prUrl,
					},
				});
				await pearls.addComment(
					pearlId,
					`${prResult.alreadyExisted ? "Linked existing" : "Opened"} Pull Request: ${prResult.prUrl}`,
				);
				conductor.emitEvent("pearl:updated", { pearlId, pearl: updated });
				return { ...prResult, mode, status: updated.status };
			}

			case "fail_work": {
				const pearlId = String(args.pearlId);
				const reason = String(args.reason || "Work failed via MCP");
				const existing = await pearls.get(pearlId);
				if (existing.status === "needs_human") {
					throw new Error(
						`Cannot fail_work on ${pearlId}: pearl is paused in needs_human awaiting a human decision. End your turn and wait for human resolution.`,
					);
				}

				let autonomyCfg: { triageRole?: string; maxTriageAttempts?: number } | undefined;
				try {
					autonomyCfg = getConfig().autonomy;
				} catch {
					// Use defaults when config not loaded
				}
				const triageDecision = shouldRouteToTriage(existing, autonomyCfg);
				if (triageDecision.route) {
					conductor.getQueueInstance().clearSession(pearlId);
					const triageLabels = Array.from(
						new Set([...(existing.labels || []), "triage:active"]),
					);
					const updated = await pearls.update(pearlId, {
						status: "open",
						labels: triageLabels,
						context: {
							...(existing.context || {}),
							triage_pending: true,
							triage_count: triageDecision.attempt,
							triage_role: triageDecision.role,
							triage_previous_assignee: existing.assignee || "worker",
							triage_trigger: "worker_failed",
							triage_reason: reason,
							last_failure_reason: reason,
						},
					});
					await pearls.addComment(
						pearlId,
						`Worker reported blocker — routing to Architect Triage (${triageDecision.attempt}/${triageDecision.maxAttempts}, role: ${triageDecision.role}): ${reason}`,
					);
					conductor.emitEvent("pearl:updated", { pearlId, pearl: updated });
					conductor.pauseRunForDecision(pearlId);
					return {
						status: "triage",
						pearl: updated,
						triage: triageDecision,
						message: `Routed blocker on ${pearlId} to Architect Triage (${triageDecision.attempt}/${triageDecision.maxAttempts}). STOP and end your turn now.`,
					};
				}

				const labels = Array.from(
					new Set([...(existing.labels || []), "hitl", "hitl:decision", "escalation"]),
				);
				const priorTriage = getLatestTriageEntry(existing);
				const pendingDecision = {
					id: `dec-${Date.now().toString(36)}`,
					source: "worker_failed",
					question: `Worker reported a blocker on this ticket: ${reason}`,
					...(priorTriage
						? {
								triage_diagnosis: priorTriage.diagnosis,
								triage_guidance: priorTriage.guidance,
								triage_attempt: priorTriage.attempt,
							}
						: {}),
					allow_free_text: true,
					created_at: new Date().toISOString(),
					options: [
						{
							id: "retry",
							label: "Send back to worker with guidance",
							rationale: "Reopen the ticket for another attempt (or add custom instructions below)",
							recommended: true,
						},
						{
							id: "approve",
							label: "Accept current work and mark done",
							rationale: "Accept the committed work as sufficient and unblock downstream tickets",
						},
						{
							id: "close_failed",
							label: "Close ticket as failed",
							rationale: "Mark ticket closed with the failed label",
						},
					],
				};
				const updated = await pearls.update(pearlId, {
					status: "needs_human",
					labels,
					context: {
						...(existing.context || {}),
						triage_pending: false,
						pending_decision: pendingDecision,
						last_failure_reason: reason,
					},
					output: { failed: true, reason },
				});
				await pearls.addComment(pearlId, `Worker reported blocker (escalated to human): ${reason}`);
				conductor.emitEvent("decision:requested", { pearlId, decision: pendingDecision });
				conductor.emitEvent("pearl:updated", { pearlId, pearl: updated });
				conductor.pauseRunForDecision(pearlId);
				return {
					status: "needs_human",
					pearl: updated,
					decision: pendingDecision,
					message: `Escalated blocker on ${pearlId} to human review. STOP and end your turn now.`,
				};
			}

			case "resolve_triage": {
				const pearlId = String(args.pearlId);
				const decision = String(args.decision || "");
				const diagnosis = String(args.diagnosis || "").trim();
				const guidance = typeof args.guidance === "string" ? args.guidance.trim() : "";
				const addAffectedFiles = Array.isArray(args.addAffectedFiles)
					? args.addAffectedFiles.map(String).filter((f) => f.trim().length > 0)
					: [];

				if (decision !== "reopen_with_guidance" && decision !== "escalate_human") {
					throw new Error("resolve_triage decision must be 'reopen_with_guidance' or 'escalate_human'.");
				}
				if (!diagnosis) {
					throw new Error("resolve_triage requires a non-empty diagnosis.");
				}
				if (decision === "reopen_with_guidance" && !guidance) {
					throw new Error("resolve_triage with decision='reopen_with_guidance' requires concrete guidance.");
				}

				const current = await pearls.get(pearlId);
				const existingCtx = (current.context || {}) as Record<string, any>;
				const attempt = Number(existingCtx.triage_count || 1);
				const role = String(existingCtx.triage_role || "architect");
				const trigger =
					existingCtx.triage_trigger === "max_rejections" ? "max_rejections" : "worker_failed";
				const prevHistory: TriageHistoryEntry[] = Array.isArray(existingCtx.triage_history)
					? [...(existingCtx.triage_history as TriageHistoryEntry[])]
					: [];

				const entry: TriageHistoryEntry = {
					attempt,
					trigger,
					role,
					decision,
					diagnosis,
					...(guidance ? { guidance } : {}),
					...(addAffectedFiles.length > 0 ? { added_files: addAffectedFiles } : {}),
					resolved_at: new Date().toISOString(),
				};
				prevHistory.push(entry);

				let maxRejections = 4;
				try {
					maxRejections = getConfig().autonomy?.maxRejections ?? 4;
				} catch {
					// Use default
				}

				const baseLabels = (current.labels || []).filter((l) => l !== "triage:active");

				if (decision === "reopen_with_guidance") {
					conductor.getQueueInstance().clearSession(pearlId);
					const existingFiles = Array.isArray(existingCtx.affected_files)
						? (existingCtx.affected_files as string[])
						: [];
					const mergedFiles =
						addAffectedFiles.length > 0
							? Array.from(new Set([...existingFiles, ...addAffectedFiles]))
							: existingFiles;
					// Grant at most 2 remaining Gatekeeper attempts after triage guidance (no full reset).
					const nextRejectionFloor = Math.max(0, maxRejections - 2);
					const nextRejections = Math.min(
						Number(existingCtx.rejection_count || 0),
						nextRejectionFloor,
					);

					const restoredAssignee =
						typeof existingCtx.triage_previous_assignee === "string" &&
						existingCtx.triage_previous_assignee.trim()
							? existingCtx.triage_previous_assignee.trim()
							: "worker";
					const updated = await pearls.update(pearlId, {
						status: "open",
						assignee: restoredAssignee,
						labels: Array.from(new Set([...baseLabels, "triage:guided"])),
						// @ts-expect-error remove_labels is supported by PearlsClient.update
						remove_labels: ["triage:active"],
						context: {
							...existingCtx,
							triage_pending: false,
							triage_history: prevHistory,
							rejection_count: nextRejections,
							...(mergedFiles.length > 0 ? { affected_files: mergedFiles } : {}),
						},
					});
					await pearls.addComment(
						pearlId,
						`Architect Triage (${attempt}) → reopened with guidance:\n- Diagnosis: ${diagnosis}\n- Guidance: ${guidance}${addAffectedFiles.length > 0 ? `\n- Added affected_files: ${addAffectedFiles.join(", ")}` : ""}`,
					);
					conductor.emitEvent("pearl:updated", { pearlId, pearl: updated });
					if (typeof conductor.completeTriageTurn === "function") {
						conductor.completeTriageTurn(pearlId);
					}
					return {
						status: "open",
						decision,
						pearl: updated,
						message: `Reopened ${pearlId} for worker with Architect Triage guidance. STOP and end your turn now.`,
					};
				}

				// decision === "escalate_human"
				const rawOptions = Array.isArray(args.humanOptions)
					? (args.humanOptions as Array<{
							id: string;
							label: string;
							rationale?: string;
							recommended?: boolean;
						}>)
					: [];
				const options =
					rawOptions.length > 0
						? rawOptions
						: [
								{
									id: "retry",
									label: "Send back to worker with guidance",
									rationale: guidance || "Reopen the ticket with your guidance below",
									recommended: true,
								},
								{
									id: "approve",
									label: "Accept current work and mark done",
									rationale: "Accept committed work as sufficient and unblock downstream tickets",
								},
								{
									id: "close_failed",
									label: "Close ticket as failed",
									rationale: "Mark ticket closed with the failed label",
								},
							];
				const question =
					typeof args.humanQuestion === "string" && args.humanQuestion.trim()
						? args.humanQuestion.trim()
						: `Architect Triage escalated this ticket: ${diagnosis}`;
				const pendingDecision = {
					id: `dec-${Date.now().toString(36)}`,
					source: "architect_triage",
					question,
					triage_diagnosis: diagnosis,
					...(guidance ? { triage_guidance: guidance } : {}),
					triage_attempt: attempt,
					allow_free_text: true,
					created_at: new Date().toISOString(),
					options,
				};

				const restoredAssignee =
					typeof existingCtx.triage_previous_assignee === "string" &&
					existingCtx.triage_previous_assignee.trim()
						? existingCtx.triage_previous_assignee.trim()
						: "worker";
				const updated = await pearls.update(pearlId, {
					status: "needs_human",
					assignee: restoredAssignee,
					labels: Array.from(
						new Set([...baseLabels, "triage:escalated", "hitl", "hitl:decision", "escalation"]),
					),
					// @ts-expect-error remove_labels is supported by PearlsClient.update
					remove_labels: ["triage:active"],
					context: {
						...existingCtx,
						triage_pending: false,
						triage_history: prevHistory,
						pending_decision: pendingDecision,
					},
				});
				await pearls.addComment(
					pearlId,
					`Architect Triage (${attempt}) → escalated to human:\n- Diagnosis: ${diagnosis}`,
				);
				conductor.emitEvent("decision:requested", { pearlId, decision: pendingDecision });
				conductor.emitEvent("pearl:updated", { pearlId, pearl: updated });
				conductor.pauseRunForDecision(pearlId);
				return {
					status: "needs_human",
					decision,
					pearl: updated,
					pending_decision: pendingDecision,
					message: `Escalated ${pearlId} to human review with diagnosis. STOP and end your turn now.`,
				};
			}

			case "record_proof": {
				const pearlId = String(args.pearlId);
				const current = await pearls.get(pearlId);
				const existingCtx = current.context || {};
				const existingProofs = Array.isArray(existingCtx.proofs)
					? [...(existingCtx.proofs as Array<Record<string, unknown>>)]
					: [];
				const artifact = {
					kind: String(args.kind || "manual"),
					label: String(args.label),
					status: args.status === "pass" ? "pass" : "fail",
					command: typeof args.command === "string" ? args.command : undefined,
					output: typeof args.output === "string" ? args.output.slice(0, 4000) : undefined,
					url: typeof args.url === "string" ? args.url : undefined,
					recorded_by: "mcp",
					recorded_at: new Date().toISOString(),
				};
				existingProofs.push(artifact);
				const updated = await pearls.update(pearlId, {
					context: { ...existingCtx, proofs: existingProofs },
				});
				await pearls.addComment(
					pearlId,
					`Proof recorded [${artifact.status.toUpperCase()}] (${artifact.kind}): ${artifact.label}`,
				);
				conductor.emitEvent("pearl:updated", { pearlId, pearl: updated });
				return { recorded: true, proof: artifact };
			}

			case "approve_ticket":
			case "approve_work": {
				const pearlId = String(args.pearlId);
				const note = String(args.acceptance_test || args.note || "Approved via MCP");
				const current = await pearls.get(pearlId);
				const reqProofs = Array.isArray(current.context?.required_proofs)
					? (current.context.required_proofs as Array<{
							kind?: string;
							label: string;
							command?: string;
							required?: boolean;
						}>)
					: [];
				const recordedProofs = Array.isArray(current.context?.proofs)
					? (current.context.proofs as Array<{
							label: string;
							status: string;
							command?: string;
						}>)
					: [];
				const missingProofs = reqProofs
					.filter((rp) => rp.required !== false)
					.filter((rp) => {
						const reqLabel = rp.label.trim().toLowerCase();
						const reqCmd = rp.command?.trim();
						return !recordedProofs.some((p) => {
							if (p.status !== "pass") return false;
							if (p.label.trim().toLowerCase() === reqLabel) return true;
							if (reqCmd && typeof p.command === "string" && p.command.trim().includes(reqCmd)) {
								return true;
							}
							return false;
						});
					});

				if (missingProofs.length > 0) {
					const hints = missingProofs
						.map(
							(rp) =>
								`record_proof({ pearlId: "${pearlId}", kind: "${rp.kind || "command"}", label: "${rp.label}", status: "pass"${rp.command ? `, command: ${JSON.stringify(rp.command)}` : ""} })`,
						)
						.join("; ");
					throw new Error(
						`Cannot approve ${pearlId}: missing passing required proofs: ${missingProofs.map((rp) => `"${rp.label}"`).join(", ")}. Call ${hints} using the exact label before calling approve_work.`,
					);
				}

				// O1: If this ticket ran in a parallel warm worktree slot, serialize-rebase & fast-forward
				// onto the Goal integration branch before marking `done` so downstream tickets see its commits.
				const landRes = await conductor.landParallelWorktreeIfNeeded(pearlId);
				if (!landRes.ok) {
					if (landRes.mode === "conflict") {
						const conflictMsg = `Merge/rebase conflict when landing onto the Goal integration branch: ${landRes.message || "conflicting edits"}. Rebase onto the latest Goal branch, resolve conflicts, rerun required proofs, commit, and call submit_work.`;
						conductor.getQueueInstance().clearSession(pearlId);
						const existingCtx = current.context || {};
						const history = Array.isArray(existingCtx.rejection_history)
							? [...(existingCtx.rejection_history as string[]), conflictMsg]
							: [conflictMsg];
						const requeued = await pearls.update(pearlId, {
							status: "open",
							context: {
								...existingCtx,
								last_rejection_feedback: conflictMsg,
								rejection_history: history,
							},
						});
						await pearls.addComment(pearlId, `Parallel landing conflict — returned to worker: ${conflictMsg}`);
						conductor.emitEvent("pearl:updated", { pearlId, pearl: requeued });
						return { status: "open", conflict: true, message: conflictMsg, pearl: requeued };
					}
					throw new Error(
						`Cannot approve ${pearlId}: failed to land parallel worktree onto Goal branch: ${landRes.message || "unknown error"}`,
					);
				}

				// F1/I1: Tag parent Phase Gate `phase:awaiting-remediation` BEFORE marking verify_phase `done`
				// so Conductor's poll loop cannot auto-close the gate prematurely in between updates.
				if (current.labels?.includes("step:verify_phase")) {
					const out = (current.output || {}) as Record<string, unknown>;
					const verdict = typeof out.verdict === "string" ? out.verdict.toLowerCase() : "";
					const remTickets = Array.isArray(out.tickets) ? out.tickets : [];
					const gateId =
						typeof current.context?.phase_gate_id === "string"
							? current.context.phase_gate_id
							: current.parent;
					if (gateId && (verdict === "remediate" || remTickets.length > 0)) {
						const gatePearl = await pearls.get(gateId).catch(() => null);
						if (gatePearl) {
							const nextGateLabels = Array.from(
								new Set([...(gatePearl.labels || []), "phase:awaiting-remediation"]),
							);
							const updatedGate = await pearls.update(gateId, { labels: nextGateLabels });
							await pearls.addComment(
								gateId,
								`Phase Integration Audit requested remediation (${remTickets.length} ticket${remTickets.length === 1 ? "" : "s"}) — gate held open until resolved.`,
							);
							conductor.emitEvent("pearl:updated", { pearlId: gateId, pearl: updatedGate });
						}
					}
				}

				const updated = await pearls.update(pearlId, {
					status: "done",
					acceptance_test: note,
				});
				if (landRes.mode === "landed") {
					await pearls.addComment(
						pearlId,
						`Landed parallel slot onto Goal branch (${landRes.mergedCommit || "ff"}${landRes.rebased ? ", rebased" : ""}).`,
					);
				}
				await pearls.addComment(pearlId, `Approved: ${note}`);

				// O2: Auto-land standalone Quick Task worktree onto base branch if opted in
				let autoLanded: { baseBranch: string; headSha?: string } | undefined;
				if (
					!current.parent &&
					current.context?.auto_land === true &&
					worktrees
				) {
					const standaloneWt = worktrees.get(pearlId);
					if (standaloneWt && standaloneWt.status === "active") {
						const autoRes = worktrees.landLocal(pearlId, {
							strategy: "ff-only",
							cleanup: true,
							fetch: false,
						});
						if (autoRes.ok) {
							autoLanded = { baseBranch: autoRes.baseBranch, headSha: autoRes.headSha };
							if (autoRes.cleaned) {
								conductor.emitEvent("worktree:cleaned", { moleculeId: pearlId });
							}
							await pearls.addComment(
								pearlId,
								`Auto-landed standalone worktree onto \`${autoRes.baseBranch}\` (${autoRes.headSha?.slice(0, 8) || "HEAD"}).`,
							);
						} else {
							await pearls.addComment(
								pearlId,
								`Auto-land skipped (${autoRes.error || "conflict"}) — worktree remains active for manual landing.`,
							);
						}
					}
				}

				// O4: Optionally auto-draft a Brain lesson candidate when enabled in autonomy config
				const rejectionCount = Number(current.context?.rejection_count || 0);
				const lastFeedback =
					typeof current.context?.last_rejection_feedback === "string"
						? current.context.last_rejection_feedback
						: "";
				let autoDraftLessons = false;
				try {
					autoDraftLessons = getConfig().autonomy?.autoDraftGatekeeperLessons === true;
				} catch {
					// Default off when config not loaded
				}
				let lessonId: string | undefined;
				if (autoDraftLessons && rejectionCount > 0 && lastFeedback && brainRootDir) {
					try {
						const brain = new BrainIndex(brainRootDir);
						try {
							const lesson = brain.recordLessonCandidate({
								title: `Lesson: ${current.title}`,
								pearlId,
								rejectionFeedback: lastFeedback,
								resolutionNote: note,
								tags: ["lesson", "gatekeeper", ...(current.labels || []).filter((l) => !l.startsWith("step:") && !l.startsWith("formula:"))],
							});
							lessonId = lesson.id;
						} finally {
							brain.close();
						}
					} catch (err) {
						logger.warn(`[Brain] Failed to record lesson candidate for ${pearlId}: ${String(err)}`);
					}
				}

				conductor.emitEvent("pearl:updated", { pearlId, pearl: updated });
				return {
					status: "done",
					pearl: updated,
					...(lessonId ? { lessonCandidate: lessonId } : {}),
					...(autoLanded ? { autoLanded } : {}),
				};
			}

			case "reject_work": {
				const pearlId = String(args.pearlId);
				const feedback = String(args.feedback || "Rejected via MCP");
				// Clear saved ACP session so the worker's retry starts with fresh context + Gatekeeper feedback
				// instead of replaying a defeated conversation thread.
				conductor.getQueueInstance().clearSession(pearlId);
				const current = await pearls.get(pearlId);
				const existingCtx = current.context || {};
				const nextRejections = Number(existingCtx.rejection_count || 0) + 1;
				let maxRejections = 4;
				try {
					maxRejections = getConfig().autonomy?.maxRejections ?? 4;
				} catch {
					// Use default when config not loaded
				}

				const prevHistory = Array.isArray(existingCtx.rejection_history)
					? [...(existingCtx.rejection_history as string[])]
					: [];
				prevHistory.push(feedback);

				if (nextRejections >= maxRejections) {
					let autonomyCfg: { triageRole?: string; maxTriageAttempts?: number } | undefined;
					try {
						autonomyCfg = getConfig().autonomy;
					} catch {
						// Use defaults
					}
					const triageDecision = shouldRouteToTriage(current, autonomyCfg);
					if (triageDecision.route) {
						const triageLabels = Array.from(
							new Set([...(current.labels || []), "triage:active"]),
						);
						const updated = await pearls.update(pearlId, {
							status: "open",
							labels: triageLabels,
							context: {
								...existingCtx,
								rejection_count: nextRejections,
								last_rejection_feedback: feedback,
								rejection_history: prevHistory,
								triage_pending: true,
								triage_count: triageDecision.attempt,
								triage_role: triageDecision.role,
								triage_previous_assignee: current.assignee || "worker",
								triage_trigger: "max_rejections",
								triage_reason: feedback,
							},
						});
						await pearls.addComment(
							pearlId,
							`Reached ${nextRejections}/${maxRejections} Gatekeeper rejections — routing to Architect Triage (${triageDecision.attempt}/${triageDecision.maxAttempts}, role: ${triageDecision.role}): ${feedback}`,
						);
						conductor.emitEvent("pearl:updated", { pearlId, pearl: updated });
						return { status: "triage", rejections: nextRejections, triage: triageDecision, pearl: updated };
					}

					const priorTriage = getLatestTriageEntry(current);
					const updated = await pearls.update(pearlId, {
						status: "needs_human",
						labels: Array.from(new Set([...(current.labels || []), "needs_human", "escalation"])),
						context: {
							...existingCtx,
							triage_pending: false,
							rejection_count: nextRejections,
							last_rejection_feedback: feedback,
							rejection_history: prevHistory,
							pending_decision: {
								source: "gatekeeper_rejection",
								question: `Gatekeeper rejected this ticket ${nextRejections} times. Latest feedback: ${feedback}`,
								...(priorTriage
									? {
											triage_diagnosis: priorTriage.diagnosis,
											triage_guidance: priorTriage.guidance,
											triage_attempt: priorTriage.attempt,
										}
									: {}),
								options: [
									{ id: "approve", label: "Approve anyway", rationale: "Accept current work and move forward" },
									{ id: "retry", label: "Send back to worker", rationale: "Reset rejection counter and retry with guidance" },
								],
							},
						},
					});
					await pearls.addComment(
						pearlId,
						`Escalated to needs_human after ${nextRejections} Gatekeeper rejections: ${feedback}`,
					);
					conductor.emitEvent("decision:requested", { pearlId, pearl: updated });
					conductor.emitEvent("pearl:updated", { pearlId, pearl: updated });
					return { status: "needs_human", rejections: nextRejections, pearl: updated };
				}

				const updated = await pearls.update(pearlId, {
					status: "open",
					context: {
						...existingCtx,
						rejection_count: nextRejections,
						last_rejection_feedback: feedback,
						rejection_history: prevHistory,
					},
				});
				await pearls.addComment(pearlId, `Rejected by Gatekeeper (${nextRejections}/${maxRejections}): ${feedback}`);
				conductor.emitEvent("pearl:updated", { pearlId, pearl: updated });
				return { status: "open", rejections: nextRejections, pearl: updated };
			}

			case "create_goal": {
				const runner = new GoalRunner(pearls, workflowEngine, worktrees);
				const created = await runner.createGoal(args as unknown as CreateGoalRequest);
				conductor.emitEvent("pearl:updated", { pearlId: created.goalId });
				return created;
			}

			default:
				throw new Error(`Unknown MCP tool: ${name}`);
		}
	}
}
