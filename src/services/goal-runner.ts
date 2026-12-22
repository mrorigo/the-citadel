import { logger } from "../core/logger";
import type { Pearl, PearlsClient } from "../core/pearls";
import type { WorkflowEngine } from "./workflow-engine";

export interface GoalTicketSpec {
	key: string;
	title?: string;
	formula?: string;
	vars?: Record<string, string>;
	dependsOn?: string[];
}

export interface CreateGoalRequest {
	title: string;
	description?: string;
	tickets: GoalTicketSpec[];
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

export class GoalRunner {
	private pearls: PearlsClient;
	private workflowEngine: WorkflowEngine;

	constructor(pearls: PearlsClient, workflowEngine: WorkflowEngine) {
		this.pearls = pearls;
		this.workflowEngine = workflowEngine;
	}

	async createGoal(req: CreateGoalRequest): Promise<{ goalId: string; ticketIds: Record<string, string> }> {
		if (!req.title?.trim()) {
			throw new Error("Goal title is required");
		}
		if (!Array.isArray(req.tickets) || req.tickets.length === 0) {
			throw new Error("Goal must include at least one ticket");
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
		});

		const ticketIds: Record<string, string> = {};
		let workflowInitialized = false;

		for (const spec of req.tickets) {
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
				const task = await this.pearls.create(spec.title || spec.key, {
					parent: goal.id,
					labels: [`goal:${slug}`],
					context: spec.vars || {},
				});
				ticketIds[spec.key] = task.id;
			}
		}

		// Wire dependsOn links between tickets in the Goal
		for (const spec of req.tickets) {
			const childId = ticketIds[spec.key];
			if (!childId || !spec.dependsOn?.length) continue;

			for (const depKey of spec.dependsOn) {
				const blockerId = ticketIds[depKey];
				if (blockerId && blockerId !== childId) {
					await this.pearls.addDependency(childId, blockerId);
				}
			}
		}

		logger.info(`[GoalRunner] Created goal ${goal.id} with ${req.tickets.length} tickets`);
		return { goalId: goal.id, ticketIds };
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
