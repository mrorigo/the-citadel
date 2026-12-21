import { spawnSync } from "node:child_process";
import { logger } from "../core/logger";
import type { Pearl, PearlsClient } from "../core/pearls";
import type { Conductor } from "./conductor";
import type { WorktreeManager } from "./worktree-manager";

export interface PrStatusSnapshot {
	state: "OPEN" | "MERGED" | "CLOSED";
	reviewDecision?: string;
	mergeStateStatus?: string;
	checksPassing: boolean;
	raw?: unknown;
}

export type FetchPrStatusFn = (prUrl: string) => Promise<PrStatusSnapshot | null>;

export async function defaultFetchPrStatus(prUrl: string): Promise<PrStatusSnapshot | null> {
	const res = spawnSync(
		"gh",
		["pr", "view", prUrl, "--json", "state,reviewDecision,mergeStateStatus,statusCheckRollup"],
		{ encoding: "utf-8" },
	);
	if (res.status !== 0 || !res.stdout) return null;

	try {
		const data = JSON.parse(res.stdout) as {
			state: "OPEN" | "MERGED" | "CLOSED";
			reviewDecision?: string;
			mergeStateStatus?: string;
			statusCheckRollup?: Array<{ conclusion?: string; state?: string }>;
		};
		const checks = data.statusCheckRollup || [];
		const checksPassing =
			checks.length === 0 ||
			checks.every(
				(c) =>
					c.conclusion === "SUCCESS" ||
					c.conclusion === "NEUTRAL" ||
					c.conclusion === "SKIPPED" ||
					c.state === "SUCCESS",
			);
		return {
			state: data.state,
			reviewDecision: data.reviewDecision,
			mergeStateStatus: data.mergeStateStatus,
			checksPassing,
			raw: data,
		};
	} catch {
		return null;
	}
}

export class GitHubWatcher {
	private pearls: PearlsClient;
	private conductor: Conductor;
	private worktrees?: WorktreeManager;
	private fetchPrStatus: FetchPrStatusFn;
	private intervalMs: number;
	private timer: Timer | null = null;

	constructor(options: {
		pearls: PearlsClient;
		conductor: Conductor;
		worktrees?: WorktreeManager;
		fetchPrStatus?: FetchPrStatusFn;
		intervalMs?: number;
	}) {
		this.pearls = options.pearls;
		this.conductor = options.conductor;
		this.worktrees = options.worktrees;
		this.fetchPrStatus = options.fetchPrStatus || defaultFetchPrStatus;
		this.intervalMs = options.intervalMs ?? 30_000;
	}

	public start(): void {
		if (this.timer) return;
		this.timer = setInterval(() => {
			void this.pollOnce().catch((err) => {
				logger.warn("[GitHubWatcher] Poll error:", err);
			});
		}, this.intervalMs);
	}

	public stop(): void {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
	}

	private extractPrUrl(pearl: Pearl): string | undefined {
		const metaUrl = pearl.metadata?.pr_url;
		if (typeof metaUrl === "string" && metaUrl.length > 0) return metaUrl;
		const ctxUrl = pearl.context?.pr_url;
		if (typeof ctxUrl === "string" && ctxUrl.length > 0) return ctxUrl;
		return undefined;
	}

	public async pollOnce(): Promise<Array<{ pearlId: string; action: "merged" | "updated" }>> {
		const reviewPearls = await this.pearls.list("review");
		const results: Array<{ pearlId: string; action: "merged" | "updated" }> = [];

		for (const pearl of reviewPearls) {
			const prUrl = this.extractPrUrl(pearl);
			if (!prUrl) continue;

			const snap = await this.fetchPrStatus(prUrl);
			if (!snap) continue;

			if (snap.state === "MERGED") {
				const updated = await this.pearls.update(pearl.id, {
					status: "done",
					acceptance_test: pearl.acceptance_test || `PR merged: ${prUrl}`,
					context: {
						...(pearl.context || {}),
						pr_status: snap,
					},
				});
				this.conductor.emitEvent("pearl:updated", { pearlId: pearl.id, pearl: updated });

				const moleculeId = pearl.parent || pearl.id;
				if (this.worktrees?.cleanup(moleculeId)) {
					this.conductor.emitEvent("worktree:cleaned", { moleculeId, pearlId: pearl.id });
				}
				results.push({ pearlId: pearl.id, action: "merged" });
			} else {
				const updated = await this.pearls.update(pearl.id, {
					context: {
						...(pearl.context || {}),
						pr_status: snap,
					},
				});
				this.conductor.emitEvent("pearl:updated", { pearlId: pearl.id, pearl: updated });
				results.push({ pearlId: pearl.id, action: "updated" });
			}
		}

		return results;
	}
}
