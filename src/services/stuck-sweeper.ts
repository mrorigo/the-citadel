import { logger } from "../core/logger";
import type { Pearl, PearlsClient } from "../core/pearls";
import type { Ticket, WorkQueue } from "../core/queue";

export type PearlHealthKind =
	| "healthy"
	| "waiting-decision"
	| "waiting-ci"
	| "running-but-stale"
	| "orphaned-runtime"
	| "retry-exhausted";

export interface StuckSweepResult {
	requeued: string[];
	escalated: string[];
}

export interface StuckWorkSweeperOptions {
	staleHeartbeatMs?: number;
	maxStaleRecoveries?: number;
	onEvent?: (type: "ticket:queued" | "decision:requested" | "pearl:updated", payload: Record<string, unknown>) => void;
}

export function classifyPearlHealth(
	pearl: Pearl,
	latestTicket: Ticket | undefined,
	now: number,
	staleHeartbeatMs: number,
): PearlHealthKind {
	if (pearl.status === "needs_human") {
		return pearl.context?.pending_decision ? "waiting-decision" : "healthy";
	}
	if (pearl.status === "review") {
		return pearl.context?.pr_url || pearl.metadata?.pr_url ? "waiting-ci" : "healthy";
	}
	if (pearl.status === "done" || pearl.status === "verify") {
		return "healthy";
	}

	if (latestTicket?.status === "processing") {
		const lastBeat = latestTicket.heartbeat_at || latestTicket.started_at || latestTicket.created_at;
		if (now - lastBeat > staleHeartbeatMs) {
			return "running-but-stale";
		}
		return "healthy";
	}

	if (pearl.status === "in_progress") {
		if (!latestTicket || latestTicket.status === "completed") {
			return "orphaned-runtime";
		}
		if (latestTicket.status === "failed") {
			return "retry-exhausted";
		}
	}

	return "healthy";
}

export class StuckWorkSweeper {
	private pearls: PearlsClient;
	private queue: WorkQueue;
	private staleHeartbeatMs: number;
	private maxStaleRecoveries: number;
	private onEvent?: StuckWorkSweeperOptions["onEvent"];

	constructor(pearls: PearlsClient, queue: WorkQueue, options: StuckWorkSweeperOptions = {}) {
		this.pearls = pearls;
		this.queue = queue;
		this.staleHeartbeatMs = options.staleHeartbeatMs ?? 120_000;
		this.maxStaleRecoveries = options.maxStaleRecoveries ?? 1;
		this.onEvent = options.onEvent;
	}

	public async sweep(now: number = Date.now()): Promise<StuckSweepResult> {
		const result: StuckSweepResult = { requeued: [], escalated: [] };
		const allPearls = await this.pearls.getAll();
		const allTickets =
			typeof this.queue.getAllTickets === "function" ? this.queue.getAllTickets() : [];

		const latestTicketByPearl = new Map<string, Ticket>();
		for (const t of allTickets) {
			const prev = latestTicketByPearl.get(t.pearl_id);
			if (!prev || t.created_at > prev.created_at) {
				latestTicketByPearl.set(t.pearl_id, t);
			}
		}

		for (const pearl of allPearls) {
			const ticket = latestTicketByPearl.get(pearl.id);
			const health = classifyPearlHealth(pearl, ticket, now, this.staleHeartbeatMs);

			if (
				health !== "running-but-stale" &&
				health !== "orphaned-runtime" &&
				health !== "retry-exhausted"
			) {
				continue;
			}

			const existingCtx = pearl.context || {};
			const recoveries =
				typeof existingCtx.stale_recoveries === "number" ? existingCtx.stale_recoveries : 0;

			if (health !== "retry-exhausted" && recoveries < this.maxStaleRecoveries) {
				const reason = health === "running-but-stale" ? "stalled_heartbeat" : "orphaned_runtime";
				const requeued = this.queue.requeue(pearl.id, reason);
				if (!requeued) {
					this.queue.enqueue(pearl.id, pearl.priority, pearl.assignee || "worker", {
						blockedReason: reason,
					});
				}
				// Cancel any stale processing/queued tickets so they cannot later overwrite needs_human
			if (typeof this.queue.cancelActiveTickets === "function") {
				this.queue.cancelActiveTickets(pearl.id, health);
			}

			const updated = await this.pearls.update(pearl.id, {
					status: "open",
					context: { ...existingCtx, stale_recoveries: recoveries + 1 },
				});
				await this.pearls.addComment(
					pearl.id,
					`Stuck-work sweeper detected ${health}; requeued automatically (attempt ${recoveries + 1}/${this.maxStaleRecoveries}).`,
				);
				this.onEvent?.("ticket:queued", {
					pearlId: pearl.id,
					role: ticket?.target_role || pearl.assignee || "worker",
					reason,
				});
				this.onEvent?.("pearl:updated", { pearlId: pearl.id, pearl: updated });
				result.requeued.push(pearl.id);
				logger.warn(`[StuckSweeper] Auto-requeued ${pearl.id} (${health})`);
				continue;
			}

			// Bounded escalation to needs_human with a structured Decision Card
			const decision = {
				id: `stuck_${pearl.id}_${now}`,
				source: "stuck_sweeper",
				question: `Task "${pearl.title}" appears stuck (${health}). How should Citadel proceed?`,
				options: [
					{
						id: "requeue",
						label: "Requeue & resume",
						description: "Release the current lease and pick up where the session left off.",
						recommended: true,
					},
					{
						id: "reset",
						label: "Restart step fresh",
						description: "Clear saved session state and run this step from scratch.",
					},
					{
						id: "abort",
						label: "Pause / keep on hold",
						description: "Leave paused for manual inspection.",
					},
				],
				created_at: new Date(now).toISOString(),
			};

			// Cancel any stale processing/queued tickets so they cannot later overwrite needs_human
			if (typeof this.queue.cancelActiveTickets === "function") {
				this.queue.cancelActiveTickets(pearl.id, health);
			}

			const updated = await this.pearls.update(pearl.id, {
				status: "needs_human",
				context: {
					...existingCtx,
					pending_decision: decision,
					stuck_reason: health,
				},
			});
			await this.pearls.addComment(
				pearl.id,
				`Stuck-work sweeper escalated to needs_human (${health}; recoveries exhausted).`,
			);
			this.onEvent?.("decision:requested", { pearlId: pearl.id, decision });
			this.onEvent?.("pearl:updated", { pearlId: pearl.id, pearl: updated });
			result.escalated.push(pearl.id);
			logger.warn(`[StuckSweeper] Escalated ${pearl.id} to needs_human (${health})`);
		}

		return result;
	}
}
