import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { type AutonomyPolicy, evaluateAutonomyPolicy } from "../core/autonomy";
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
export type MergePrFn = (prUrl: string) => Promise<boolean>;
export type GetChangedFilesFn = (pearl: Pearl, worktrees?: WorktreeManager) => string[];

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

export async function defaultMergePr(prUrl: string): Promise<boolean> {
	const res = spawnSync("gh", ["pr", "merge", prUrl, "--squash", "--delete-branch"], {
		encoding: "utf-8",
	});
	return res.status === 0;
}

export function defaultGetChangedFiles(pearl: Pearl, worktrees?: WorktreeManager): string[] {
	const moleculeId = pearl.parent || pearl.id;
	const wt = worktrees?.get(moleculeId);
	const cwd = wt && wt.status === "active" && existsSync(wt.path) ? wt.path : process.cwd();

	let baseRef = "HEAD";
	for (const candidate of ["origin/main", "main", "master"]) {
		const check = spawnSync("git", ["rev-parse", "--verify", "--quiet", candidate], { cwd });
		if (check.status === 0) {
			baseRef = candidate;
			break;
		}
	}

	const rangeArgs = baseRef === "HEAD" ? ["diff", "HEAD", "--name-only"] : ["diff", `${baseRef}...HEAD`, "--name-only"];
	const res = spawnSync("git", rangeArgs, { cwd, encoding: "utf-8" });
	return (res.stdout || "")
		.split("\n")
		.map((f) => f.trim())
		.filter(Boolean);
}

export class GitHubWatcher {
	private pearls: PearlsClient;
	private conductor: Conductor;
	private worktrees?: WorktreeManager;
	private autonomy?: Partial<AutonomyPolicy>;
	private fetchPrStatus: FetchPrStatusFn;
	private mergePr: MergePrFn;
	private getChangedFiles: GetChangedFilesFn;
	private intervalMs: number;
	private timer: Timer | null = null;
	private isPolling = false;
	private stopped = false;

	constructor(options: {
		pearls: PearlsClient;
		conductor: Conductor;
		worktrees?: WorktreeManager;
		autonomy?: Partial<AutonomyPolicy>;
		fetchPrStatus?: FetchPrStatusFn;
		mergePr?: MergePrFn;
		getChangedFiles?: GetChangedFilesFn;
		intervalMs?: number;
	}) {
		this.pearls = options.pearls;
		this.conductor = options.conductor;
		this.worktrees = options.worktrees;
		this.autonomy = options.autonomy;
		this.fetchPrStatus = options.fetchPrStatus || defaultFetchPrStatus;
		this.mergePr = options.mergePr || defaultMergePr;
		this.getChangedFiles = options.getChangedFiles || defaultGetChangedFiles;
		this.intervalMs = options.intervalMs ?? 30_000;
	}

	public start(): void {
		if (this.timer) return;
		this.stopped = false;
		this.timer = setInterval(() => {
			if (this.isPolling || this.stopped) return;
			void this.pollOnce().catch((err) => {
				logger.warn("[GitHubWatcher] Poll error:", err);
			});
		}, this.intervalMs);
	}

	public stop(): void {
		this.stopped = true;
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

	public async pollOnce(): Promise<
		Array<{ pearlId: string; action: "merged" | "auto_merged" | "closed" | "updated" }>
	> {
		if (this.isPolling) return [];
		this.isPolling = true;
		try {
		const reviewPearls = await this.pearls.list("review");
		const results: Array<{
			pearlId: string;
			action: "merged" | "auto_merged" | "closed" | "updated";
		}> = [];

		for (const pearl of reviewPearls) {
			if (this.stopped) break;
			const prUrl = this.extractPrUrl(pearl);
			if (!prUrl) continue;

			const snap = await this.fetchPrStatus(prUrl);
			if (!snap || this.stopped) continue;

			const moleculeId = pearl.parent || pearl.id;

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

				if (this.worktrees?.cleanup(moleculeId)) {
					this.conductor.emitEvent("worktree:cleaned", { moleculeId, pearlId: pearl.id });
				}
				results.push({ pearlId: pearl.id, action: "merged" });
				continue;
			}

			if (snap.state === "CLOSED") {
				const updated = await this.pearls.update(pearl.id, {
					status: "needs_human",
					context: {
						...(pearl.context || {}),
						pr_status: snap,
						stuck_reason: "pr_closed",
					},
				});
				this.conductor.emitEvent("pearl:updated", { pearlId: pearl.id, pearl: updated });
				results.push({ pearlId: pearl.id, action: "closed" });
				continue;
			}

			// Evaluate autonomy policy for OPEN PRs
			const changedFiles = this.getChangedFiles(pearl, this.worktrees);
			const evaluation = evaluateAutonomyPolicy(changedFiles, this.autonomy, snap.checksPassing);

			if (snap.state === "OPEN" && evaluation.canAutoMerge) {
				const merged = await this.mergePr(prUrl);
				if (merged) {
					const updated = await this.pearls.update(pearl.id, {
						status: "done",
						acceptance_test: pearl.acceptance_test || `Auto-merged PR: ${prUrl}`,
						context: {
							...(pearl.context || {}),
							pr_status: { ...snap, state: "MERGED" },
							autonomy_evaluation: evaluation,
						},
					});
					this.conductor.emitEvent("pearl:updated", {
						pearlId: pearl.id,
						pearl: updated,
						autoMerged: true,
					});
					if (this.worktrees?.cleanup(moleculeId)) {
						this.conductor.emitEvent("worktree:cleaned", { moleculeId, pearlId: pearl.id });
					}
					results.push({ pearlId: pearl.id, action: "auto_merged" });
					continue;
				}
			}

			const updated = await this.pearls.update(pearl.id, {
				context: {
					...(pearl.context || {}),
					pr_status: snap,
					autonomy_evaluation: evaluation,
				},
			});
			this.conductor.emitEvent("pearl:updated", { pearlId: pearl.id, pearl: updated });
			results.push({ pearlId: pearl.id, action: "updated" });
		}

		return results;
		} finally {
			this.isPolling = false;
		}
	}
}
