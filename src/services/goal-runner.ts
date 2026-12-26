import type { AutonomyPresetName } from "../core/autonomy";
import { logger } from "../core/logger";
import type { Pearl, PearlsClient } from "../core/pearls";
import type { WorkflowEngine } from "./workflow-engine";
import type { WorktreeManager, WorktreeRecord } from "./worktree-manager";

export interface GoalProofSpec {
	kind: "command" | "file" | "pr" | "manual";
	label: string;
	command?: string;
	path?: string;
	required?: boolean;
}

export interface GoalTicketSpec {
	key: string;
	title?: string;
	description?: string;
	formula?: string;
	vars?: Record<string, string>;
	dependsOn?: string[];
	assignee?: string;
	labels?: string[];
	priority?: 0 | 1 | 2 | 3 | 4;
	proofs?: GoalProofSpec[];
	affectedFiles?: string[];
}

export interface CreateGoalRequest {
	title: string;
	description?: string;
	tickets: GoalTicketSpec[];
	isolation?: "worktree" | "none";
	autonomyPreset?: AutonomyPresetName;
	appendIntegrateStep?: boolean;
}

export interface GoalSummary {
	goal: Pearl;
	tickets: Pearl[];
	stats: {
		total: number;
		open: number;
		in_progress: number;
		needs_human: number;
		verify: number;
		review: number;
		done: number;
		percent: number;
	};
}

export function validateGoalDag(tickets: GoalTicketSpec[]): void {
	const keys = new Set<string>();
	for (const t of tickets) {
		const k = t.key?.trim();
		if (!k) throw new Error("Every goal ticket must have a non-empty key");
		if (keys.has(k)) throw new Error(`Duplicate goal ticket key: '${k}'`);
		keys.add(k);
	}

	const depsByKey = new Map<string, string[]>();
	for (const t of tickets) {
		const deps = t.dependsOn || [];
		for (const dep of deps) {
			if (!keys.has(dep)) {
				throw new Error(`Ticket '${t.key}' depends on unknown ticket key '${dep}'`);
			}
			if (dep === t.key) {
				throw new Error(`Ticket '${t.key}' cannot depend on itself`);
			}
		}
		depsByKey.set(t.key, deps);
	}

	// 3-color DFS cycle detection (0=unvisited, 1=visiting, 2=visited)
	const state = new Map<string, number>();
	const visit = (key: string, trail: string[]) => {
		const cur = state.get(key) || 0;
		if (cur === 2) return;
		if (cur === 1) {
			const cycleStart = trail.indexOf(key);
			const cycle = [...trail.slice(cycleStart), key].join(" -> ");
			throw new Error(`Dependency cycle detected in goal tickets: ${cycle}`);
		}
		state.set(key, 1);
		for (const dep of depsByKey.get(key) || []) {
			visit(dep, [...trail, key]);
		}
		state.set(key, 2);
	};

	for (const key of keys) {
		visit(key, []);
	}
}

export class GoalRunner {
	private pearls: PearlsClient;
	private workflowEngine: WorkflowEngine;
	private worktrees?: WorktreeManager;

	constructor(pearls: PearlsClient, workflowEngine: WorkflowEngine, worktrees?: WorktreeManager) {
		this.pearls = pearls;
		this.workflowEngine = workflowEngine;
		this.worktrees = worktrees;
	}

	async createGoal(req: CreateGoalRequest): Promise<{
		goalId: string;
		ticketIds: Record<string, string>;
		worktree?: { branch: string; path: string; port: number };
	}> {
		if (!req.title?.trim()) {
			throw new Error("Goal title is required");
		}
		if (!Array.isArray(req.tickets) || req.tickets.length === 0) {
			throw new Error("Goal must include at least one ticket");
		}

		const specs: GoalTicketSpec[] = req.tickets.map((t) => ({ ...t }));
		validateGoalDag(specs);

		// Optionally append a final Integrate & PR step depending on all leaf tickets
		if (req.appendIntegrateStep && req.isolation === "worktree") {
			const referenced = new Set<string>();
			for (const t of specs) {
				for (const d of t.dependsOn || []) referenced.add(d);
			}
			const leafKeys = specs.map((t) => t.key).filter((k) => !referenced.has(k));
			if (!specs.some((t) => t.key === "integrate")) {
				specs.push({
					key: "integrate",
					title: `Integrate: ${req.title}`,
					description:
						"Rebase the shared goal worktree branch against the base branch, verify tests pass, and land locally or open a Pull Request via `integrate_worktree`.",
					assignee: "integrator",
					labels: ["tag:git", "tag:pr"],
					dependsOn: leafKeys,
				});
			}
		}

		const slug = req.title
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 40);

		const goal = await this.pearls.create(req.title, {
			type: "goal",
			description: req.description,
			labels: ["goal", `goal:${slug}`],
			context: req.autonomyPreset ? { autonomy_preset: req.autonomyPreset } : undefined,
		});

		let worktreeRecord: WorktreeRecord | undefined;
		if (req.isolation === "worktree" && this.worktrees) {
			worktreeRecord = this.worktrees.provision(goal.id, slug || "goal");
			await this.pearls.update(goal.id, {
				context: {
					...(goal.context || {}),
					worktree_branch: worktreeRecord.branch,
					worktree_path: worktreeRecord.path,
					worktree_port: worktreeRecord.port,
				},
			});
		}

		const ticketIds: Record<string, string> = {};
		let workflowInitialized = false;

		for (const spec of specs) {
			if (spec.formula) {
				if (!workflowInitialized) {
					await this.workflowEngine.init();
					workflowInitialized = true;
				}
				const molId = await this.workflowEngine.instantiateFormula(
					spec.formula,
					spec.vars || {},
					goal.id,
				);
				ticketIds[spec.key] = molId;
			} else {
				const taskContext: Record<string, unknown> = { ...(spec.vars || {}) };
				if (req.autonomyPreset) {
					taskContext.autonomy_preset = req.autonomyPreset;
				}
				if (spec.assignee) {
					taskContext.role = spec.assignee;
				}
				if (Array.isArray(spec.proofs) && spec.proofs.length > 0) {
					taskContext.required_proofs = spec.proofs.map((p) => ({
						kind: p.kind,
						label: p.label,
						command: p.command,
						path: p.path,
						required: p.required ?? true,
					}));
				}
				if (Array.isArray(spec.affectedFiles) && spec.affectedFiles.length > 0) {
					taskContext.affected_files = spec.affectedFiles;
				}
				if (worktreeRecord) {
					taskContext.worktree_branch = worktreeRecord.branch;
				}

				const labels = Array.from(new Set([`goal:${slug}`, ...(spec.labels || [])]));
				const task = await this.pearls.create(spec.title || spec.key, {
					parent: goal.id,
					description: spec.description,
					assignee: spec.assignee,
					priority: spec.priority ?? 2,
					labels,
					context: Object.keys(taskContext).length > 0 ? taskContext : undefined,
				});
				ticketIds[spec.key] = task.id;
			}
		}

		// Wire dependsOn links between tickets in the Goal
		for (const spec of specs) {
			const childId = ticketIds[spec.key];
			if (!childId || !spec.dependsOn?.length) continue;

			for (const depKey of spec.dependsOn) {
				const blockerId = ticketIds[depKey];
				if (blockerId && blockerId !== childId) {
					await this.pearls.addDependency(childId, blockerId);
				}
			}
		}

		logger.info(
			`[GoalRunner] Created goal ${goal.id} with ${specs.length} tickets${worktreeRecord ? ` (worktree: ${worktreeRecord.branch})` : ""}`,
		);
		return {
			goalId: goal.id,
			ticketIds,
			...(worktreeRecord
				? {
						worktree: {
							branch: worktreeRecord.branch,
							path: worktreeRecord.path,
							port: worktreeRecord.port,
						},
					}
				: {}),
		};
	}

	async listGoals(): Promise<GoalSummary[]> {
		const all = await this.pearls.getAll();
		const goals = all.filter((p) => p.type === "goal" || p.labels?.includes("goal"));

		return goals.map((goal) => {
			const children = all.filter((p) => p.parent === goal.id);
			const stats = {
				total: children.length,
				open: children.filter((c) => c.status === "open").length,
				in_progress: children.filter((c) => c.status === "in_progress").length,
				needs_human: children.filter((c) => c.status === "needs_human").length,
				verify: children.filter((c) => c.status === "verify").length,
				review: children.filter((c) => c.status === "review").length,
				done: children.filter((c) => c.status === "done").length,
				percent: 0,
			};
			stats.percent = stats.total > 0 ? Math.round((stats.done / stats.total) * 100) : 0;
			return { goal, tickets: children, stats };
		});
	}
}
