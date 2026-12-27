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

export interface GoalPhaseSpec {
	key: string;
	title: string;
	scope: string;
	specSections?: string[];
	dependsOn?: string[];
	exitCriteria?: string;
}

export interface CreateStaggeredGoalRequest {
	title: string;
	description?: string;
	specPath?: string;
	stack?: string;
	commands?: Record<string, string>;
	phases: GoalPhaseSpec[];
	isolation?: "worktree" | "none";
	autonomyPreset?: AutonomyPresetName;
	appendIntegrateStep?: boolean;
}

export interface ExpandPhaseRequest {
	planPearlId: string;
	tickets: GoalTicketSpec[];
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
		const cookingIds: string[] = [];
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

				const labels = Array.from(
					new Set([`goal:${slug}`, "molecule:cooking", ...(spec.labels || [])]),
				);
				const task = await this.pearls.create(spec.title || spec.key, {
					parent: goal.id,
					description: spec.description,
					assignee: spec.assignee,
					priority: spec.priority ?? 2,
					labels,
					context: Object.keys(taskContext).length > 0 ? taskContext : undefined,
				});
				ticketIds[spec.key] = task.id;
				cookingIds.push(task.id);
			}
		}

		// Wire dependsOn links between tickets in the Goal before releasing them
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

		// Release cooked pearls so Conductor only sees them after all dependencies are wired
		for (const childId of cookingIds) {
			await this.pearls.update(childId, {
				// @ts-expect-error remove_labels is supported by PearlsClient.update
				remove_labels: ["molecule:cooking"],
			});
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

	async createStaggeredGoal(req: CreateStaggeredGoalRequest): Promise<{
		goalId: string;
		phaseIds: Record<string, { planId: string; gateId: string }>;
		ticketIds: Record<string, string>;
		worktree?: { branch: string; path: string; port: number };
	}> {
		if (!req.title?.trim()) {
			throw new Error("Goal title is required");
		}
		if (!Array.isArray(req.phases) || req.phases.length === 0) {
			throw new Error("Staggered goal must include at least one phase");
		}

		// Validate phase DAG using the same cycle/key validator
		validateGoalDag(
			req.phases.map((p) => ({
				key: p.key,
				title: p.title,
				dependsOn: p.dependsOn,
			})),
		);

		const slug = req.title
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 40);

		const goal = await this.pearls.create(req.title, {
			type: "goal",
			description: req.description,
			labels: ["goal", `goal:${slug}`, "goal:staggered"],
			context: {
				...(req.autonomyPreset ? { autonomy_preset: req.autonomyPreset } : {}),
				staggered: true,
				spec_path: req.specPath || "SPEC.md",
				stack: req.stack || "auto",
				commands: req.commands || {},
			},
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

		const phaseIds: Record<string, { planId: string; gateId: string }> = {};
		const ticketIds: Record<string, string> = {};
		const cookingIds: string[] = [];

		const phaseOutputSchema = {
			type: "object",
			required: ["title", "summary", "tickets"],
			properties: {
				title: { type: "string" },
				summary: { type: "string" },
				tickets: {
					type: "array",
					minItems: 1,
					items: {
						type: "object",
						required: ["key", "title", "description"],
					},
				},
			},
		};

		const commandsHint =
			req.commands && Object.keys(req.commands).length > 0
				? Object.entries(req.commands)
						.map(([k, v]) => `- ${k}: \`${v}\``)
						.join("\n")
				: "- Use the workspace test/typecheck/lint commands from AGENTS.md";

		// 1. Create gate + plan pearl for each phase (marked molecule:cooking until deps are wired)
		for (const phase of req.phases) {
			const gate = await this.pearls.create(`Phase Gate: ${phase.title}`, {
				type: "epic",
				parent: goal.id,
				description: `Tracks completion of all implementation tickets for phase **${phase.title}** (${phase.key}).${phase.exitCriteria ? `\n\nExit criteria: ${phase.exitCriteria}` : ""}`,
				labels: [`goal:${slug}`, "phase:gate", "phase:awaiting-expansion", `phase:${phase.key}`],
				context: {
					phase_key: phase.key,
					phase_title: phase.title,
					worktree_molecule_id: goal.id,
					...(worktreeRecord ? { worktree_branch: worktreeRecord.branch } : {}),
					...(req.autonomyPreset ? { autonomy_preset: req.autonomyPreset } : {}),
				},
			});

			const sectionsLine =
				phase.specSections && phase.specSections.length > 0
					? `- Relevant spec sections: ${phase.specSections.join(", ")}`
					: "- Inspect the relevant sections of the spec file";

			const planDesc = [
				`Plan implementation tickets for **Phase ${phase.key}: ${phase.title}** (Goal: ${req.title}, stack: \`${req.stack || "auto"}\`).`,
				"",
				`- Spec file: \`${req.specPath || "SPEC.md"}\``,
				sectionsLine,
				`- Phase scope: ${phase.scope}`,
				phase.exitCriteria ? `- Phase exit criteria: ${phase.exitCriteria}` : "",
				"",
				"## Instructions",
				"- Inspect the **current worktree code** (built by earlier phases) and read ONLY the relevant spec sections in 200-300 line chunks (never run bare `cat SPEC.md`).",
				"- Decompose this single phase into focused, surgical tickets (typically **3-10 tickets**, aiming for 1 cohesive subsystem and roughly 2-6 files per ticket so a worker finishes every requirement, edge case, and test cleanly in a single pass).",
				"- Cover the phase's stated scope and listed spec sections without spilling into unrelated downstream phases.",
				"- Every ticket `description` must have 4-6 concrete bullets citing exact spec sections, types/functions, edge cases, and required unit/fixture tests.",
				"- Include runnable command proofs on every ticket:",
				commandsHint,
				"- Call `submit_work` with `noChangesRequired: true` and `output` JSON `{ title, summary, tickets: [{ key, title, description, dependsOn, affected_files, proofs }] }`.",
			]
				.filter(Boolean)
				.join("\n");

			const planPearl = await this.pearls.create(`Plan Phase: ${phase.title}`, {
				parent: goal.id,
				assignee: "architect",
				priority: 2,
				description: planDesc,
				labels: [
					`goal:${slug}`,
					"tag:planning",
					"step:plan_phase",
					`phase:${phase.key}`,
					"molecule:cooking",
				],
				context: {
					role: "architect",
					phase_key: phase.key,
					phase_title: phase.title,
					phase_gate_id: gate.id,
					goal_id: goal.id,
					goal_slug: slug,
					worktree_molecule_id: goal.id,
					...(worktreeRecord ? { worktree_branch: worktreeRecord.branch } : {}),
					...(req.autonomyPreset ? { autonomy_preset: req.autonomyPreset } : {}),
					spec_path: req.specPath || "SPEC.md",
					stack: req.stack || "auto",
					commands: req.commands || {},
					output_schema: phaseOutputSchema,
				},
			});

			phaseIds[phase.key] = { planId: planPearl.id, gateId: gate.id };
			ticketIds[`plan:${phase.key}`] = planPearl.id;
			ticketIds[`gate:${phase.key}`] = gate.id;
			cookingIds.push(planPearl.id);
		}

		// 2. Wire dependencies: gate depends on plan; plan depends on upstream phase gates
		for (const phase of req.phases) {
			const ids = phaseIds[phase.key];
			if (!ids) continue;
			await this.pearls.addDependency(ids.gateId, ids.planId);
			for (const depKey of phase.dependsOn || []) {
				const upstream = phaseIds[depKey];
				if (upstream) {
					await this.pearls.addDependency(ids.planId, upstream.gateId);
				}
			}
		}

		// 3. Optionally append final Integrate & PR step depending on all leaf phase gates
		if (req.appendIntegrateStep && req.isolation === "worktree") {
			const referenced = new Set<string>();
			for (const p of req.phases) {
				for (const d of p.dependsOn || []) referenced.add(d);
			}
			const leafGateIds = req.phases
				.filter((p) => !referenced.has(p.key))
				.map((p) => phaseIds[p.key]?.gateId)
				.filter((id): id is string => Boolean(id));

			const integratePearl = await this.pearls.create(`Integrate: ${req.title}`, {
				parent: goal.id,
				assignee: "integrator",
				priority: 2,
				description:
					"Rebase the shared goal worktree branch against the base branch, verify tests pass, and land locally or open a Pull Request via `integrate_worktree`.",
				labels: [`goal:${slug}`, "tag:git", "tag:pr", "molecule:cooking"],
				context: {
					role: "integrator",
					worktree_molecule_id: goal.id,
					...(worktreeRecord ? { worktree_branch: worktreeRecord.branch } : {}),
					...(req.autonomyPreset ? { autonomy_preset: req.autonomyPreset } : {}),
				},
			});
			for (const gateId of leafGateIds) {
				await this.pearls.addDependency(integratePearl.id, gateId);
			}
			ticketIds.integrate = integratePearl.id;
			cookingIds.push(integratePearl.id);
		}

		// 4. Release cooked pearls after all dependencies are wired
		for (const childId of cookingIds) {
			await this.pearls.update(childId, {
				// @ts-expect-error remove_labels is supported by PearlsClient.update
				remove_labels: ["molecule:cooking"],
			});
		}

		logger.info(
			`[GoalRunner] Created staggered goal ${goal.id} with ${req.phases.length} phases${worktreeRecord ? ` (worktree: ${worktreeRecord.branch})` : ""}`,
		);
		return {
			goalId: goal.id,
			phaseIds,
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

	async expandPhase(req: ExpandPhaseRequest): Promise<{
		goalId: string;
		gateId: string;
		phaseKey: string;
		ticketIds: Record<string, string>;
	}> {
		if (!Array.isArray(req.tickets) || req.tickets.length === 0) {
			throw new Error("Phase expansion must include at least one ticket");
		}
		const specs: GoalTicketSpec[] = req.tickets.map((t) => ({ ...t }));
		validateGoalDag(specs);

		const planPearl = await this.pearls.get(req.planPearlId);
		const ctx = (planPearl.context || {}) as Record<string, unknown>;
		const gateId = typeof ctx.phase_gate_id === "string" ? ctx.phase_gate_id : "";
		const goalId =
			(typeof ctx.goal_id === "string" && ctx.goal_id) ||
			(typeof ctx.worktree_molecule_id === "string" && ctx.worktree_molecule_id) ||
			planPearl.parent ||
			"";
		const phaseKey = typeof ctx.phase_key === "string" ? ctx.phase_key : planPearl.id;
		const goalSlug = typeof ctx.goal_slug === "string" ? ctx.goal_slug : "goal";
		const worktreeBranch = typeof ctx.worktree_branch === "string" ? ctx.worktree_branch : undefined;
		const autonomyPreset =
			typeof ctx.autonomy_preset === "string" ? (ctx.autonomy_preset as AutonomyPresetName) : undefined;

		if (!gateId || !goalId) {
			throw new Error(`Pearl ${req.planPearlId} is not a staggered phase plan (missing phase_gate_id).`);
		}

		const ticketIds: Record<string, string> = {};
		const cookingIds: string[] = [];

		for (const spec of specs) {
			const taskContext: Record<string, unknown> = {
				...(spec.vars || {}),
				worktree_molecule_id: goalId,
				phase_key: phaseKey,
			};
			if (autonomyPreset) taskContext.autonomy_preset = autonomyPreset;
			if (spec.assignee) taskContext.role = spec.assignee;
			if (worktreeBranch) taskContext.worktree_branch = worktreeBranch;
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

			const labels = Array.from(
				new Set([`goal:${goalSlug}`, `phase:${phaseKey}`, "molecule:cooking", ...(spec.labels || [])]),
			);
			const task = await this.pearls.create(spec.title || spec.key, {
				parent: gateId,
				description: spec.description,
				assignee: spec.assignee || "worker",
				priority: spec.priority ?? 2,
				labels,
				context: taskContext,
			});
			ticketIds[spec.key] = task.id;
			cookingIds.push(task.id);
		}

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

		// Release cooked child tickets and clear phase:awaiting-expansion on the gate
		for (const childId of cookingIds) {
			await this.pearls.update(childId, {
				// @ts-expect-error remove_labels is supported by PearlsClient.update
				remove_labels: ["molecule:cooking"],
			});
		}
		await this.pearls.update(gateId, {
			// @ts-expect-error remove_labels is supported by PearlsClient.update
			remove_labels: ["phase:awaiting-expansion"],
		});

		logger.info(
			`[GoalRunner] Expanded phase ${phaseKey} (gate ${gateId}) with ${specs.length} tickets on goal ${goalId}`,
		);
		return { goalId, gateId, phaseKey, ticketIds };
	}

	async listGoals(): Promise<GoalSummary[]> {
		const all = await this.pearls.getAll();
		const goals = all.filter((p) => p.type === "goal" || p.labels?.includes("goal"));

		return goals.map((goal) => {
			// Collect direct children and nested phase grandchildren (e.g., tickets under Phase Gate epics)
			const directIds = new Set(all.filter((p) => p.parent === goal.id).map((p) => p.id));
			const descendants = all.filter(
				(p) =>
					p.id !== goal.id &&
					(p.parent === goal.id ||
						(p.parent && directIds.has(p.parent)) ||
						p.context?.worktree_molecule_id === goal.id),
			);
			const actionable = descendants.filter((p) => p.type !== "epic" && p.type !== "goal");
			const stats = {
				total: actionable.length,
				open: actionable.filter((c) => c.status === "open").length,
				in_progress: actionable.filter((c) => c.status === "in_progress").length,
				needs_human: actionable.filter((c) => c.status === "needs_human").length,
				verify: actionable.filter((c) => c.status === "verify").length,
				review: actionable.filter((c) => c.status === "review").length,
				done: actionable.filter((c) => c.status === "done").length,
				percent: 0,
			};
			stats.percent = stats.total > 0 ? Math.round((stats.done / stats.total) * 100) : 0;
			return { goal, tickets: descendants, stats };
		});
	}
}
