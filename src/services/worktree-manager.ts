import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { logger } from "../core/logger";
import {
	getWorktreeIntegrationStatus,
	type LandLocalOptions,
	type LandLocalResult,
	landWorktreeLocal,
	type OpenPrOptions,
	type OpenPrResult,
	openWorktreePullRequest,
	type RebaseWorktreeOptions,
	type RebaseWorktreeResult,
	rebaseWorktreeOntoBase,
	type WorktreeIntegrationStatus,
} from "./worktree-integration";
import {
	type LandSlotResult,
	type SlotLease,
	WorktreeSlotPool,
} from "./worktree-slots";

export type {
	LandLocalOptions,
	LandLocalResult,
	LandSlotResult,
	OpenPrOptions,
	OpenPrResult,
	RebaseWorktreeOptions,
	RebaseWorktreeResult,
	SlotLease,
	WorktreeIntegrationStatus,
};

export interface WorktreeRecord {
	molecule_id: string;
	branch: string;
	path: string;
	port: number;
	status: "active" | "cleaned";
	created_at: number;
	updated_at: number;
}

export interface ProvisionOptions {
	baseRef?: string;
	setupCommand?: string;
}

export interface WorktreeManagerOptions {
	repoRoot?: string;
	worktreesRoot?: string;
	dbPath?: string;
	basePort?: number;
	setupCommand?: string;
}

export class WorktreeManager {
	private repoRoot: string;
	private worktreesRoot: string;
	private db: Database;
	private basePort: number;
	private setupCommand?: string;
	private slotPool: WorktreeSlotPool;

	constructor(options: WorktreeManagerOptions = {}) {
		this.repoRoot = resolve(options.repoRoot || process.cwd());
		this.worktreesRoot = resolve(
			options.worktreesRoot || join(dirname(this.repoRoot), ".citadel-worktrees"),
		);
		const dbPath = options.dbPath || join(this.repoRoot, ".citadel", "worktrees.sqlite");
		mkdirSync(dirname(dbPath), { recursive: true });
		this.db = new Database(dbPath);
		this.basePort = options.basePort ?? 4200;
		this.setupCommand = options.setupCommand;
		this.init();
		this.slotPool = new WorktreeSlotPool(
			this.repoRoot,
			this.worktreesRoot,
			options.setupCommand,
			this.db,
		);
		this.slotPool.rehydrate(this.list("active"));
	}

	private init(): void {
		this.db.run("PRAGMA journal_mode = WAL");
		this.db.run("PRAGMA busy_timeout = 5000");

		this.db.run(`
			CREATE TABLE IF NOT EXISTS worktrees (
				molecule_id TEXT PRIMARY KEY,
				branch TEXT NOT NULL,
				path TEXT NOT NULL,
				port INTEGER NOT NULL,
				status TEXT NOT NULL DEFAULT 'active',
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			)
		`);
	}

	private allocatePort(): number {
		const rows = this.db
			.query(`SELECT port FROM worktrees WHERE status = 'active'`)
			.all() as Array<{ port: number }>;
		const used = new Set(rows.map((r) => r.port));
		let port = this.basePort;
		while (used.has(port)) {
			port++;
		}
		return port;
	}

	private sanitizeSlug(slug: string): string {
		return (
			slug
				.toLowerCase()
				.replace(/[^a-z0-9-]+/g, "-")
				.replace(/^-+|-+$/g, "")
				.slice(0, 40) || "task"
		);
	}

	public get(moleculeId: string): WorktreeRecord | null {
		return this.db
			.query(`SELECT * FROM worktrees WHERE molecule_id = ?`)
			.get(moleculeId) as WorktreeRecord | null;
	}

	public list(status?: "active" | "cleaned"): WorktreeRecord[] {
		if (status) {
			return this.db
				.query(`SELECT * FROM worktrees WHERE status = ? ORDER BY created_at DESC`)
				.all(status) as WorktreeRecord[];
		}
		return this.db
			.query(`SELECT * FROM worktrees ORDER BY created_at DESC`)
			.all() as WorktreeRecord[];
	}

	public provision(
		moleculeId: string,
		slug: string,
		options: ProvisionOptions = {},
	): WorktreeRecord {
		const existing = this.get(moleculeId);
		if (existing && existing.status === "active" && existsSync(existing.path)) {
			return existing;
		}

		mkdirSync(this.worktreesRoot, { recursive: true });

		const repoName = this.sanitizeSlug(basename(this.repoRoot));
		const safeSlug = this.sanitizeSlug(slug);
		const shortId = this.sanitizeSlug(moleculeId).slice(-8);
		const dirName = `${repoName}-${safeSlug}-${shortId}`;
		const worktreePath = join(this.worktreesRoot, dirName);
		const branch = `citadel/${safeSlug}-${shortId}`;
		const baseRef = options.baseRef || "HEAD";
		const port = this.allocatePort();

		logger.info(`[WorktreeManager] Provisioning worktree ${worktreePath} on branch ${branch}`);

		// Check if branch already exists
		const branchExists =
			spawnSync("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], {
				cwd: this.repoRoot,
			}).status === 0;

		const gitArgs = branchExists
			? ["worktree", "add", worktreePath, branch]
			: ["worktree", "add", "-b", branch, worktreePath, baseRef];

		const res = spawnSync("git", gitArgs, {
			cwd: this.repoRoot,
			encoding: "utf-8",
		});

		if (res.status !== 0) {
			throw new Error(
				`Failed to provision git worktree at ${worktreePath}: ${res.stderr || res.stdout}`,
			);
		}

		// Write per-worktree environment metadata
		writeFileSync(
			join(worktreePath, ".env.worktree"),
			`PORT=${port}\nCITADEL_MOLECULE_ID=${moleculeId}\nCITADEL_BRANCH=${branch}\n`,
			"utf-8",
		);

		if (options.setupCommand) {
			const setupRes = spawnSync(options.setupCommand, {
				cwd: worktreePath,
				shell: true,
				encoding: "utf-8",
			});
			if (setupRes.status !== 0) {
				logger.warn(
					`[WorktreeManager] setupCommand failed in ${worktreePath}: ${setupRes.stderr}`,
				);
			}
		}

		const now = Date.now();
		this.db.run(
			`
			INSERT OR REPLACE INTO worktrees (molecule_id, branch, path, port, status, created_at, updated_at)
			VALUES (?, ?, ?, ?, 'active', ?, ?)
		`,
			[moleculeId, branch, worktreePath, port, now, now],
		);

		return this.get(moleculeId)!;
	}

	public cleanup(moleculeId: string): boolean {
		const record = this.get(moleculeId);
		if (!record) return false;

		if (existsSync(record.path)) {
			const res = spawnSync("git", ["worktree", "remove", "--force", record.path], {
				cwd: this.repoRoot,
				encoding: "utf-8",
			});
			if (res.status !== 0) {
				logger.warn(
					`[WorktreeManager] git worktree remove warning for ${record.path}: ${res.stderr}`,
				);
			}
		}

		spawnSync("git", ["worktree", "prune"], { cwd: this.repoRoot });

		this.db.run(
			`UPDATE worktrees SET status = 'cleaned', updated_at = ? WHERE molecule_id = ?`,
			[Date.now(), moleculeId],
		);
		logger.info(`[WorktreeManager] Cleaned up worktree for ${moleculeId} (${record.path})`);
		return true;
	}

	public isMergedAndClean(record: WorktreeRecord): boolean {
		if (!existsSync(record.path)) return true;

		// Check for uncommitted changes (ignoring .env.worktree)
		const statusRes = spawnSync("git", ["status", "--porcelain"], {
			cwd: record.path,
			encoding: "utf-8",
		});
		if (statusRes.status !== 0) return false;
		const dirtyLines = (statusRes.stdout || "")
			.split("\n")
			.map((l) => l.trim())
			.filter((l) => l && !l.endsWith(".env.worktree"));
		if (dirtyLines.length > 0) return false;

		// Check if branch is already an ancestor of repoRoot HEAD
		const mergeRes = spawnSync("git", ["merge-base", "--is-ancestor", record.branch, "HEAD"], {
			cwd: this.repoRoot,
		});
		return mergeRes.status === 0;
	}

	public cleanupIfMerged(moleculeId: string): boolean {
		const record = this.get(moleculeId);
		if (!record || record.status !== "active") return false;
		if (!this.isMergedAndClean(record)) return false;
		return this.cleanup(moleculeId);
	}

	public pruneMerged(options: { dryRun?: boolean } = {}): { pruned: string[]; skipped: string[] } {
		const active = this.list("active");
		const pruned: string[] = [];
		const skipped: string[] = [];

		for (const rec of active) {
			if (this.isMergedAndClean(rec)) {
				pruned.push(rec.molecule_id);
				if (!options.dryRun) {
					this.cleanup(rec.molecule_id);
				}
			} else {
				skipped.push(rec.molecule_id);
			}
		}
		return { pruned, skipped };
	}

	public gc(options: { dryRun?: boolean } = {}): { pruned: string[] } {
		const active = this.list("active");
		const pruned: string[] = [];

		for (const rec of active) {
			if (!existsSync(rec.path)) {
				pruned.push(rec.molecule_id);
				if (!options.dryRun) {
					this.db.run(
						`UPDATE worktrees SET status = 'cleaned', updated_at = ? WHERE molecule_id = ?`,
						[Date.now(), rec.molecule_id],
					);
				}
			}
		}

		if (!options.dryRun) {
			spawnSync("git", ["worktree", "prune"], { cwd: this.repoRoot });
		}

		return { pruned };
	}

	public getRepoRoot(): string {
		return this.repoRoot;
	}

	public getIntegrationStatus(
		moleculeId: string,
		preferredBase?: string,
	): WorktreeIntegrationStatus | null {
		const record = this.get(moleculeId);
		if (!record || record.status !== "active") return null;
		return getWorktreeIntegrationStatus(this.repoRoot, record, preferredBase);
	}

	public rebaseOntoBase(
		moleculeId: string,
		options: RebaseWorktreeOptions = {},
	): RebaseWorktreeResult {
		const record = this.get(moleculeId);
		if (!record || record.status !== "active") {
			return {
				ok: false,
				baseRef: options.baseBranch || "main",
				message: `No active worktree found for molecule ${moleculeId}`,
			};
		}
		return rebaseWorktreeOntoBase(this.repoRoot, record, options);
	}

	public landLocal(moleculeId: string, options: LandLocalOptions = {}): LandLocalResult {
		return landWorktreeLocal(this, this.repoRoot, moleculeId, options);
	}

	public openPullRequest(moleculeId: string, options: OpenPrOptions): OpenPrResult {
		return openWorktreePullRequest(this, this.repoRoot, moleculeId, options);
	}

	public acquireTaskSlot(
		goalMoleculeId: string,
		pearlId: string,
		maxSlots = 3,
	): SlotLease | null {
		const goalRecord = this.get(goalMoleculeId);
		if (!goalRecord || goalRecord.status !== "active") return null;
		return this.slotPool.acquire(goalRecord, pearlId, maxSlots);
	}

	public getTaskSlot(pearlId: string): SlotLease | null {
		return this.slotPool.getLease(pearlId);
	}

	public getActiveTaskSlots(goalMoleculeId: string): SlotLease[] {
		return this.slotPool.getActiveLeasesForGoal(goalMoleculeId);
	}

	public async landTaskSlot(pearlId: string): Promise<LandSlotResult> {
		return this.slotPool.land(pearlId);
	}

	public releaseTaskSlot(pearlId: string, options?: { deleteBranch?: boolean }): boolean {
		return this.slotPool.release(pearlId, options);
	}

	/**
	 * Runs `command` inside a fresh detached worktree of `branch` (no leftover untracked/gitignored
	 * files from earlier development phases) and removes the ephemeral worktree afterward.
	 */
	public verifyBranchInCleanCheckout(
		branch: string,
		command: string,
		options: { timeoutMs?: number } = {},
	): { ok: boolean; exitCode: number; output: string } {
		const tempBase = mkdtempSync(join(tmpdir(), "citadel-clean-verify-"));
		const cleanPath = join(tempBase, "checkout");
		const addRes = spawnSync("git", ["worktree", "add", "--detach", cleanPath, branch], {
			cwd: this.repoRoot,
			encoding: "utf-8",
		});
		if (addRes.status !== 0) {
			rmSync(tempBase, { recursive: true, force: true });
			return {
				ok: false,
				exitCode: addRes.status ?? 1,
				output: `Failed to create clean verification checkout for ${branch}: ${(addRes.stderr || addRes.stdout || "").trim()}`,
			};
		}

		try {
			if (this.setupCommand) {
				const setupRes = spawnSync(this.setupCommand, {
					cwd: cleanPath,
					shell: true,
					encoding: "utf-8",
					timeout: options.timeoutMs ?? 5 * 60 * 1000,
				});
				if (setupRes.status !== 0) {
					return {
						ok: false,
						exitCode: setupRes.status ?? 1,
						output: `Clean-checkout setupCommand (\`${this.setupCommand}\`) failed:\n${[
							(setupRes.stdout || "").trim(),
							(setupRes.stderr || "").trim(),
						]
							.filter(Boolean)
							.join("\n")
							.slice(-4000)}`,
					};
				}
			}

			const res = spawnSync(command, {
				cwd: cleanPath,
				shell: true,
				encoding: "utf-8",
				timeout: options.timeoutMs ?? 5 * 60 * 1000,
			});
			const exitCode = res.status ?? (res.error ? 1 : 0);
			const combined = [res.error?.message, (res.stdout || "").trim(), (res.stderr || "").trim()]
				.filter(Boolean)
				.join("\n");
			const output =
				combined.length > 4000 ? `...(truncated)\n${combined.slice(-4000)}` : combined;
			return { ok: exitCode === 0, exitCode, output };
		} finally {
			spawnSync("git", ["worktree", "remove", "--force", cleanPath], {
				cwd: this.repoRoot,
				encoding: "utf-8",
			});
			spawnSync("git", ["worktree", "prune"], { cwd: this.repoRoot });
			rmSync(tempBase, { recursive: true, force: true });
		}
	}

	public close(): void {
		this.db.close();
	}
}
