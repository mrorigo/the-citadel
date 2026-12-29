import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { logger } from "../core/logger";
import type { WorktreeRecord } from "./worktree-manager";

export interface SlotLease {
	slotId: string;
	slotIndex: number;
	goalMoleculeId: string;
	goalBranch: string;
	goalPath: string;
	taskBranch: string;
	path: string;
	pearlId: string;
}

export interface LandSlotResult {
	ok: boolean;
	mode: "direct" | "landed" | "conflict" | "error";
	rebased?: boolean;
	conflictingFiles?: string[];
	mergedCommit?: string;
	message?: string;
}

function sanitize(value: string): string {
	return (
		value
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 32) || "task"
	);
}

function runGit(cwd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
	const res = spawnSync("git", args, { cwd, encoding: "utf-8" });
	return {
		ok: res.status === 0,
		stdout: (res.stdout || "").trim(),
		stderr: (res.stderr || "").trim(),
	};
}

/**
 * Manages a bounded pool of reusable warm worktree slots per Goal integration branch.
 * Keeping slot directories alive across waves preserves build caches (e.g. Rust `target/`
 * and `node_modules/`) while giving parallel workers isolated Git checkouts and branches.
 */
export class WorktreeSlotPool {
	private leasesByPearl = new Map<string, SlotLease>();
	private leasesBySlotId = new Map<string, SlotLease>();
	private mergeQueues = new Map<string, Promise<unknown>>();

	constructor(
		private readonly repoRoot: string,
		private readonly worktreesRoot: string,
		private readonly setupCommand?: string,
	) {}

	public getLease(pearlId: string): SlotLease | null {
		return this.leasesByPearl.get(pearlId) || null;
	}

	public getActiveLeasesForGoal(goalMoleculeId: string): SlotLease[] {
		return Array.from(this.leasesByPearl.values()).filter(
			(l) => l.goalMoleculeId === goalMoleculeId,
		);
	}

	/**
	 * Acquire a warm slot worktree branched from `goalRecord.branch` HEAD.
	 * If `pearlId` already holds a slot (e.g. Gatekeeper verification or Worker retry),
	 * returns the existing lease without resetting it.
	 */
	public acquire(
		goalRecord: WorktreeRecord,
		pearlId: string,
		maxSlots = 3,
	): SlotLease | null {
		const existing = this.leasesByPearl.get(pearlId);
		if (existing && existsSync(existing.path)) {
			return existing;
		}

		const limit = Math.max(1, maxSlots);
		let chosenIndex = -1;
		for (let i = 1; i <= limit; i++) {
			const candidateId = `${goalRecord.molecule_id}::slot-${i}`;
			if (!this.leasesBySlotId.has(candidateId)) {
				chosenIndex = i;
				break;
			}
		}
		if (chosenIndex === -1) return null;

		mkdirSync(this.worktreesRoot, { recursive: true });
		const repoName = sanitize(basename(this.repoRoot));
		const goalShort = sanitize(goalRecord.molecule_id).slice(-8);
		const pearlShort = sanitize(pearlId).slice(-8);
		const slotId = `${goalRecord.molecule_id}::slot-${chosenIndex}`;
		const slotPath = join(this.worktreesRoot, `${repoName}-${goalShort}-slot-${chosenIndex}`);
		const taskBranch = `citadel/task-${pearlShort}`;

		if (!existsSync(slotPath)) {
			// Provision reusable slot directory once; start detached so branch switching is clean.
			const addRes = runGit(this.repoRoot, [
				"worktree",
				"add",
				"--detach",
				slotPath,
				goalRecord.branch,
			]);
			if (!addRes.ok) {
				logger.error(
					`[WorktreeSlotPool] Failed to add warm slot at ${slotPath}: ${addRes.stderr || addRes.stdout}`,
				);
				return null;
			}
			if (this.setupCommand) {
				const setupRes = spawnSync(this.setupCommand, {
					cwd: slotPath,
					shell: true,
					encoding: "utf-8",
				});
				if (setupRes.status !== 0) {
					logger.warn(
						`[WorktreeSlotPool] setupCommand failed in ${slotPath}: ${setupRes.stderr}`,
					);
				}
			}
		}

		// Reset slot onto fresh taskBranch from goalRecord.branch HEAD.
		// Using `checkout -B` + `reset --hard` preserves gitignored build caches (target/, node_modules/).
		runGit(slotPath, ["rebase", "--abort"]);
		runGit(slotPath, ["merge", "--abort"]);
		const checkoutRes = runGit(slotPath, [
			"checkout",
			"-B",
			taskBranch,
			goalRecord.branch,
		]);
		if (!checkoutRes.ok) {
			logger.error(
				`[WorktreeSlotPool] Failed to checkout ${taskBranch} in ${slotPath}: ${checkoutRes.stderr || checkoutRes.stdout}`,
			);
			return null;
		}
		runGit(slotPath, ["reset", "--hard", goalRecord.branch]);
		// Clean only untracked non-ignored files so stray files from previous tasks don't leak,
		// while preserving gitignored caches like target/ and node_modules/.
		runGit(slotPath, ["clean", "-fd"]);

		writeFileSync(
			join(slotPath, ".env.worktree"),
			`CITADEL_MOLECULE_ID=${goalRecord.molecule_id}\nCITADEL_PEARL_ID=${pearlId}\nCITADEL_BRANCH=${taskBranch}\nCITADEL_GOAL_BRANCH=${goalRecord.branch}\nCITADEL_SLOT=${chosenIndex}\n`,
			"utf-8",
		);

		const lease: SlotLease = {
			slotId,
			slotIndex: chosenIndex,
			goalMoleculeId: goalRecord.molecule_id,
			goalBranch: goalRecord.branch,
			goalPath: goalRecord.path,
			taskBranch,
			path: slotPath,
			pearlId,
		};
		this.leasesByPearl.set(pearlId, lease);
		this.leasesBySlotId.set(slotId, lease);

		logger.info(
			`[WorktreeSlotPool] Acquired warm slot #${chosenIndex} (${slotPath}) for ${pearlId} on ${taskBranch} from ${goalRecord.branch}`,
			{ pearlId },
		);
		return lease;
	}

	/**
	 * Release a slot lease without deleting the warm worktree directory.
	 */
	public release(pearlId: string, options: { deleteBranch?: boolean } = {}): boolean {
		const lease = this.leasesByPearl.get(pearlId);
		if (!lease) return false;

		if (existsSync(lease.path)) {
			runGit(lease.path, ["rebase", "--abort"]);
			runGit(lease.path, ["checkout", "--detach", lease.goalBranch]);
		}
		if (options.deleteBranch) {
			runGit(this.repoRoot, ["branch", "-D", lease.taskBranch]);
		}

		this.leasesByPearl.delete(pearlId);
		this.leasesBySlotId.delete(lease.slotId);
		return true;
	}

	/**
	 * Serialized per-Goal land-on-approve:
	 * Rebases `taskBranch` onto `goalBranch` if needed, fast-forwards `goalBranch` in `goalPath`,
	 * releases the warm slot, and deletes the ephemeral task branch.
	 */
	public async land(pearlId: string): Promise<LandSlotResult> {
		const lease = this.leasesByPearl.get(pearlId);
		if (!lease) {
			return { ok: true, mode: "direct" };
		}

		const prev = this.mergeQueues.get(lease.goalMoleculeId) || Promise.resolve();
		const next = prev.then(() => this.performLand(lease));
		this.mergeQueues.set(
			lease.goalMoleculeId,
			next.catch(() => undefined),
		);
		return next;
	}

	private performLand(lease: SlotLease): LandSlotResult {
		if (!existsSync(lease.path)) {
			return {
				ok: false,
				mode: "error",
				message: `Slot worktree ${lease.path} does not exist`,
			};
		}
		if (!existsSync(lease.goalPath)) {
			return {
				ok: false,
				mode: "error",
				message: `Goal integration worktree ${lease.goalPath} does not exist`,
			};
		}

		// Ensure slot has no uncommitted tracked modifications (ignore .env.worktree)
		const slotStatus = runGit(lease.path, ["status", "--porcelain"]);
		const dirtySlot = slotStatus.stdout
			.split("\n")
			.map((l) => l.trim())
			.filter((l) => l && !l.endsWith(".env.worktree"));
		if (dirtySlot.length > 0) {
			return {
				ok: false,
				mode: "error",
				message: `Slot worktree has uncommitted changes (${dirtySlot.slice(0, 5).join(", ")}). Commit changes before approval.`,
			};
		}

		// Ensure Goal integration worktree is clean before fast-forwarding it
		const goalStatus = runGit(lease.goalPath, ["status", "--porcelain"]);
		const dirtyGoal = goalStatus.stdout
			.split("\n")
			.map((l) => l.trim())
			.filter((l) => l && !l.endsWith(".env.worktree"));
		if (dirtyGoal.length > 0) {
			return {
				ok: false,
				mode: "error",
				message: `Goal worktree ${lease.goalPath} has uncommitted changes; cannot fast-forward ${lease.goalBranch}.`,
			};
		}

		// Check if taskBranch is already ahead of (fast-forwardable from) goalBranch
		const isAncestor = runGit(lease.path, [
			"merge-base",
			"--is-ancestor",
			lease.goalBranch,
			lease.taskBranch,
		]).ok;

		let rebased = false;
		if (!isAncestor) {
			const rebaseRes = runGit(lease.path, ["rebase", lease.goalBranch]);
			if (!rebaseRes.ok) {
				const conflictOut = runGit(lease.path, ["diff", "--name-only", "--diff-filter=U"]);
				const conflictingFiles = conflictOut.stdout
					.split("\n")
					.map((s) => s.trim())
					.filter(Boolean);
				runGit(lease.path, ["rebase", "--abort"]);
				return {
					ok: false,
					mode: "conflict",
					conflictingFiles,
					message: `Rebase onto ${lease.goalBranch} conflicted${conflictingFiles.length > 0 ? ` in: ${conflictingFiles.join(", ")}` : ""}. ${rebaseRes.stderr || rebaseRes.stdout}`,
				};
			}
			rebased = true;
		}

		// Fast-forward Goal integration branch in goalPath
		const ffRes = runGit(lease.goalPath, ["merge", "--ff-only", lease.taskBranch]);
		if (!ffRes.ok) {
			return {
				ok: false,
				mode: "error",
				message: `Failed to fast-forward ${lease.goalBranch} from ${lease.taskBranch}: ${ffRes.stderr || ffRes.stdout}`,
			};
		}

		const headRes = runGit(lease.goalPath, ["rev-parse", "--short", "HEAD"]);
		this.release(lease.pearlId, { deleteBranch: true });

		logger.info(
			`[WorktreeSlotPool] Landed ${lease.taskBranch} onto ${lease.goalBranch} @ ${headRes.stdout} (rebased=${rebased})`,
			{ pearlId: lease.pearlId },
		);
		return {
			ok: true,
			mode: "landed",
			rebased,
			mergedCommit: headRes.stdout || undefined,
		};
	}
}
