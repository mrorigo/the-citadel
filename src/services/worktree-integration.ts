import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { logger } from "../core/logger";
import type { WorktreeManager, WorktreeRecord } from "./worktree-manager";

export interface WorktreeIntegrationStatus {
	moleculeId: string;
	branch: string;
	path: string;
	baseBranch: string;
	aheadCount: number;
	behindCount: number;
	dirty: boolean;
	dirtyFiles: string[];
	hasRemote: boolean;
	remoteName: string | null;
	remoteUrl: string | null;
	canFastForward: boolean;
	rebaseInProgress: boolean;
	conflictedFiles: string[];
}

export interface RebaseWorktreeOptions {
	baseBranch?: string;
	fetch?: boolean;
	abortOnConflict?: boolean;
}

export interface RebaseWorktreeResult {
	ok: boolean;
	baseRef: string;
	conflicted?: boolean;
	conflictedFiles?: string[];
	aborted?: boolean;
	message?: string;
}

export interface LandLocalOptions {
	baseBranch?: string;
	strategy?: "ff-only" | "squash";
	commitMessage?: string;
	cleanup?: boolean;
	fetch?: boolean;
}

export interface LandLocalResult {
	ok: boolean;
	baseBranch: string;
	mergedBranch: string;
	strategy: "ff-only" | "squash";
	headSha?: string;
	cleaned?: boolean;
	conflicted?: boolean;
	conflictedFiles?: string[];
	error?: string;
}

export interface OpenPrOptions {
	title: string;
	body?: string;
	baseBranch?: string;
	draft?: boolean;
	rebaseFirst?: boolean;
}

export interface OpenPrResult {
	ok: boolean;
	prUrl?: string;
	alreadyExisted?: boolean;
	baseBranch: string;
	branch: string;
	conflicted?: boolean;
	conflictedFiles?: string[];
	error?: string;
}

const CITADEL_GITIGNORE_ENTRIES = [
	".citadel/*.sqlite*",
	".citadel/**/*.sqlite*",
	".citadel/worktrees/",
	".citadel/tool-results/",
	".citadel/sessions/",
	".pearls/*.lock",
	".env.worktree",
];

function ensureCitadelGitignoreSync(repoRoot: string): void {
	const gitignorePath = join(repoRoot, ".gitignore");
	const existing = existsSync(gitignorePath) ? readFileSync(gitignorePath, "utf-8") : "";
	const existingLines = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
	const missing = CITADEL_GITIGNORE_ENTRIES.filter((entry) => !existingLines.has(entry));
	if (missing.length === 0) return;

	const header = existing.includes("# The Citadel")
		? ""
		: `${existing.trim().length > 0 ? "\n\n" : ""}# The Citadel\n`;
	const prefix = header || (existing.endsWith("\n") ? "" : "\n");
	writeFileSync(gitignorePath, `${existing}${prefix}${missing.join("\n")}\n`, "utf-8");
}

function syncCitadelStateOnMain(repoRoot: string): void {
	try {
		if (!existsSync(join(repoRoot, ".citadel")) && !existsSync(join(repoRoot, ".pearls"))) {
			return;
		}
		ensureCitadelGitignoreSync(repoRoot);
		const candidates = [".gitignore", ".citadel/brain", ".pearls/issues.jsonl"].filter((p) =>
			existsSync(join(repoRoot, p)),
		);
		if (candidates.length === 0) return;
		runGit(["add", "--", ...candidates], repoRoot);
		const diffCheck = runGit(["diff", "--cached", "--quiet"], repoRoot);
		if (diffCheck.status === 0) return; // Nothing staged
		const commitRes = runGit(
			["commit", "-m", "chore(citadel): sync project brain and pearls ledger"],
			repoRoot,
		);
		if (commitRes.status !== 0) {
			runGit(
				[
					"-c",
					"user.name=Citadel",
					"-c",
					"user.email=citadel@local",
					"commit",
					"-m",
					"chore(citadel): sync project brain and pearls ledger",
				],
				repoRoot,
			);
		}
	} catch (err) {
		logger.warn(`[WorktreeIntegration] Failed to sync Citadel state on main: ${err}`);
	}
}

function runGit(args: string[], cwd: string) {
	return spawnSync("git", args, { cwd, encoding: "utf-8" });
}

function listDirtyFiles(cwd: string, ignoreCitadelState = false): string[] {
	const res = runGit(["status", "--porcelain"], cwd);
	if (res.status !== 0) return [];
	return (res.stdout || "")
		.split("\n")
		.map((line) => line.trimEnd())
		.filter((line) => line.length >= 4)
		.map((line) => line.slice(3).trim())
		.filter((file) => {
			if (!file || file === ".env.worktree" || file.endsWith("/.env.worktree")) return false;
			if (ignoreCitadelState && (file.startsWith(".pearls/") || file.startsWith(".citadel/"))) {
				return false;
			}
			return true;
		});
}

function listConflictedFiles(cwd: string): string[] {
	const res = runGit(["diff", "--name-only", "--diff-filter=U"], cwd);
	if (res.status !== 0) return [];
	return (res.stdout || "")
		.split("\n")
		.map((f) => f.trim())
		.filter(Boolean);
}

function isRebaseInProgress(cwd: string): boolean {
	const gitDirRes = runGit(["rev-parse", "--git-dir"], cwd);
	if (gitDirRes.status !== 0) return false;
	const gitDir = (gitDirRes.stdout || "").trim();
	const absGitDir = gitDir.startsWith("/") ? gitDir : join(cwd, gitDir);
	return existsSync(join(absGitDir, "rebase-merge")) || existsSync(join(absGitDir, "rebase-apply"));
}

export function resolveBaseBranch(repoRoot: string, preferred?: string): string {
	if (preferred?.trim()) {
		const check = runGit(["rev-parse", "--verify", "--quiet", preferred.trim()], repoRoot);
		if (check.status === 0) return preferred.trim();
	}
	for (const candidate of ["main", "master"]) {
		const check = runGit(["rev-parse", "--verify", "--quiet", `refs/heads/${candidate}`], repoRoot);
		if (check.status === 0) return candidate;
	}
	const headRes = runGit(["rev-parse", "--abbrev-ref", "HEAD"], repoRoot);
	const head = (headRes.stdout || "").trim();
	return head && head !== "HEAD" ? head : "main";
}

function getRemoteInfo(cwd: string): { hasRemote: boolean; remoteName: string | null; remoteUrl: string | null } {
	const originRes = runGit(["remote", "get-url", "origin"], cwd);
	if (originRes.status === 0 && originRes.stdout?.trim()) {
		return { hasRemote: true, remoteName: "origin", remoteUrl: originRes.stdout.trim() };
	}
	const listRes = runGit(["remote"], cwd);
	const first = (listRes.stdout || "")
		.split("\n")
		.map((s) => s.trim())
		.filter(Boolean)[0];
	if (!first) return { hasRemote: false, remoteName: null, remoteUrl: null };
	const urlRes = runGit(["remote", "get-url", first], cwd);
	return {
		hasRemote: true,
		remoteName: first,
		remoteUrl: urlRes.status === 0 ? urlRes.stdout.trim() : null,
	};
}

export function getWorktreeIntegrationStatus(
	repoRoot: string,
	record: WorktreeRecord,
	preferredBase?: string,
): WorktreeIntegrationStatus {
	const baseBranch = resolveBaseBranch(repoRoot, preferredBase);
	const cwd = existsSync(record.path) ? record.path : repoRoot;
	const dirtyFiles = existsSync(record.path) ? listDirtyFiles(record.path, false) : [];
	const remote = getRemoteInfo(cwd);
	const rebaseInProgress = existsSync(record.path) ? isRebaseInProgress(record.path) : false;
	const conflictedFiles = existsSync(record.path) ? listConflictedFiles(record.path) : [];

	let aheadCount = 0;
	let behindCount = 0;
	const revList = runGit(
		["rev-list", "--left-right", "--count", `${baseBranch}...${record.branch}`],
		repoRoot,
	);
	if (revList.status === 0 && revList.stdout?.trim()) {
		const parts = revList.stdout.trim().split(/\s+/);
		behindCount = Number.parseInt(parts[0] || "0", 10) || 0;
		aheadCount = Number.parseInt(parts[1] || "0", 10) || 0;
	}

	return {
		moleculeId: record.molecule_id,
		branch: record.branch,
		path: record.path,
		baseBranch,
		aheadCount,
		behindCount,
		dirty: dirtyFiles.length > 0,
		dirtyFiles,
		hasRemote: remote.hasRemote,
		remoteName: remote.remoteName,
		remoteUrl: remote.remoteUrl,
		canFastForward: behindCount === 0 && aheadCount > 0 && dirtyFiles.length === 0 && !rebaseInProgress,
		rebaseInProgress,
		conflictedFiles,
	};
}

export function rebaseWorktreeOntoBase(
	repoRoot: string,
	record: WorktreeRecord,
	options: RebaseWorktreeOptions = {},
): RebaseWorktreeResult {
	if (!existsSync(record.path)) {
		return { ok: false, baseRef: options.baseBranch || "main", message: `Worktree path does not exist: ${record.path}` };
	}
	const baseBranch = resolveBaseBranch(repoRoot, options.baseBranch);
	const remote = getRemoteInfo(record.path);
	let targetRef = baseBranch;

	if (options.fetch && remote.hasRemote && remote.remoteName) {
		const fetchRes = runGit(["fetch", remote.remoteName, baseBranch], record.path);
		if (fetchRes.status === 0) {
			const remoteRef = `${remote.remoteName}/${baseBranch}`;
			if (runGit(["rev-parse", "--verify", "--quiet", remoteRef], record.path).status === 0) {
				targetRef = remoteRef;
			}
		}
	}

	const rebaseRes = runGit(["rebase", targetRef], record.path);
	if (rebaseRes.status === 0) {
		return { ok: true, baseRef: targetRef, message: `Rebased cleanly onto ${targetRef}` };
	}

	const conflictedFiles = listConflictedFiles(record.path);
	const abortOnConflict = options.abortOnConflict !== false;
	let aborted = false;
	if (abortOnConflict && isRebaseInProgress(record.path)) {
		runGit(["rebase", "--abort"], record.path);
		aborted = true;
	}

	return {
		ok: false,
		baseRef: targetRef,
		conflicted: conflictedFiles.length > 0 || isRebaseInProgress(record.path) || aborted,
		conflictedFiles,
		aborted,
		message: (rebaseRes.stderr || rebaseRes.stdout || "Git rebase failed").trim(),
	};
}

export function landWorktreeLocal(
	worktrees: WorktreeManager,
	repoRoot: string,
	moleculeId: string,
	options: LandLocalOptions = {},
): LandLocalResult {
	const strategy = options.strategy || "ff-only";
	const record = worktrees.get(moleculeId);
	if (!record || record.status !== "active" || !existsSync(record.path)) {
		return {
			ok: false,
			baseBranch: options.baseBranch || "main",
			mergedBranch: record?.branch || "",
			strategy,
			error: `No active worktree found for molecule ${moleculeId}`,
		};
	}

	const status = getWorktreeIntegrationStatus(repoRoot, record, options.baseBranch);
	const baseBranch = status.baseBranch;

	if (status.dirty) {
		return {
			ok: false,
			baseBranch,
			mergedBranch: record.branch,
			strategy,
			error: `Worktree has uncommitted changes: ${status.dirtyFiles.join(", ")}`,
		};
	}

	if (status.aheadCount === 0) {
		return {
			ok: false,
			baseBranch,
			mergedBranch: record.branch,
			strategy,
			error: `Branch ${record.branch} has no commits ahead of ${baseBranch}`,
		};
	}

	if (status.behindCount > 0) {
		const rebase = rebaseWorktreeOntoBase(repoRoot, record, {
			baseBranch,
			fetch: options.fetch ?? false,
			abortOnConflict: true,
		});
		if (!rebase.ok) {
			return {
				ok: false,
				baseBranch,
				mergedBranch: record.branch,
				strategy,
				conflicted: rebase.conflicted,
				conflictedFiles: rebase.conflictedFiles,
				error: rebase.message || `Rebase onto ${baseBranch} failed`,
			};
		}
	}

	const currentRootBranch = (runGit(["rev-parse", "--abbrev-ref", "HEAD"], repoRoot).stdout || "").trim();
	const rootDirty = listDirtyFiles(repoRoot, true);
	if (currentRootBranch === baseBranch && rootDirty.length > 0) {
		return {
			ok: false,
			baseBranch,
			mergedBranch: record.branch,
			strategy,
			error: `Main repository has uncommitted changes: ${rootDirty.join(", ")}`,
		};
	}

	if (strategy === "ff-only") {
		const mergeRes =
			currentRootBranch === baseBranch
				? runGit(["merge", "--ff-only", record.branch], repoRoot)
				: runGit(["fetch", ".", `${record.branch}:${baseBranch}`], repoRoot);
		if (mergeRes.status !== 0) {
			return {
				ok: false,
				baseBranch,
				mergedBranch: record.branch,
				strategy,
				error: (mergeRes.stderr || mergeRes.stdout || "Fast-forward merge failed").trim(),
			};
		}
	} else {
		if (currentRootBranch !== baseBranch) {
			return {
				ok: false,
				baseBranch,
				mergedBranch: record.branch,
				strategy,
				error: `Squash merge requires repository HEAD to be on '${baseBranch}' (currently '${currentRootBranch}'). Use ff-only or switch branch.`,
			};
		}
		const squashRes = runGit(["merge", "--squash", record.branch], repoRoot);
		if (squashRes.status !== 0) {
			runGit(["merge", "--abort"], repoRoot);
			return {
				ok: false,
				baseBranch,
				mergedBranch: record.branch,
				strategy,
				error: (squashRes.stderr || squashRes.stdout || "Squash merge failed").trim(),
			};
		}
		const msg = options.commitMessage?.trim() || `feat: integrate ${record.branch}`;
		const commitRes = runGit(["commit", "-m", msg], repoRoot);
		if (commitRes.status !== 0) {
			return {
				ok: false,
				baseBranch,
				mergedBranch: record.branch,
				strategy,
				error: (commitRes.stderr || commitRes.stdout || "Squash commit failed").trim(),
			};
		}
	}

	if (currentRootBranch === baseBranch) {
		syncCitadelStateOnMain(repoRoot);
	}

	const headSha = (runGit(["rev-parse", baseBranch], repoRoot).stdout || "").trim();
	let cleaned = false;
	if (options.cleanup !== false) {
		cleaned = worktrees.cleanup(moleculeId);
		const delFlag = strategy === "squash" ? "-D" : "-d";
		const delRes = runGit(["branch", delFlag, record.branch], repoRoot);
		if (delRes.status !== 0) {
			logger.warn(`[WorktreeIntegration] Could not delete branch ${record.branch}: ${delRes.stderr}`);
		}
	}

	return {
		ok: true,
		baseBranch,
		mergedBranch: record.branch,
		strategy,
		headSha,
		cleaned,
	};
}

export function openWorktreePullRequest(
	worktrees: WorktreeManager,
	repoRoot: string,
	moleculeId: string,
	options: OpenPrOptions,
): OpenPrResult {
	const record = worktrees.get(moleculeId);
	if (!record || record.status !== "active" || !existsSync(record.path)) {
		return {
			ok: false,
			baseBranch: options.baseBranch || "main",
			branch: record?.branch || "",
			error: `No active worktree found for molecule ${moleculeId}`,
		};
	}

	const status = getWorktreeIntegrationStatus(repoRoot, record, options.baseBranch);
	const baseBranch = status.baseBranch;

	if (!status.hasRemote || !status.remoteName) {
		return {
			ok: false,
			baseBranch,
			branch: record.branch,
			error: "No Git remote configured. Use local land instead.",
		};
	}

	if (status.dirty) {
		return {
			ok: false,
			baseBranch,
			branch: record.branch,
			error: `Worktree has uncommitted changes: ${status.dirtyFiles.join(", ")}`,
		};
	}

	if (options.rebaseFirst !== false) {
		const rebase = rebaseWorktreeOntoBase(repoRoot, record, {
			baseBranch,
			fetch: true,
			abortOnConflict: true,
		});
		if (!rebase.ok) {
			return {
				ok: false,
				baseBranch,
				branch: record.branch,
				conflicted: rebase.conflicted,
				conflictedFiles: rebase.conflictedFiles,
				error: rebase.message || `Rebase onto ${baseBranch} failed`,
			};
		}
	}

	const pushRes = runGit(
		["push", "-u", status.remoteName, "HEAD", "--force-with-lease"],
		record.path,
	);
	if (pushRes.status !== 0) {
		return {
			ok: false,
			baseBranch,
			branch: record.branch,
			error: (pushRes.stderr || pushRes.stdout || "git push failed").trim(),
		};
	}

	const existingRes = spawnSync(
		"gh",
		["pr", "view", record.branch, "--json", "url"],
		{ cwd: record.path, encoding: "utf-8" },
	);
	if (existingRes.status === 0 && existingRes.stdout?.trim()) {
		try {
			const parsed = JSON.parse(existingRes.stdout) as { url?: string };
			if (parsed.url) {
				return {
					ok: true,
					prUrl: parsed.url,
					alreadyExisted: true,
					baseBranch,
					branch: record.branch,
				};
			}
		} catch {
			// continue to create
		}
	}

	const prArgs = [
		"pr",
		"create",
		"--base",
		baseBranch,
		"--head",
		record.branch,
		"--title",
		options.title,
		"--body",
		options.body || `Automated integration from Citadel worktree \`${record.branch}\`.`,
	];
	if (options.draft) {
		prArgs.push("--draft");
	}

	const createRes = spawnSync("gh", prArgs, { cwd: record.path, encoding: "utf-8" });
	if (createRes.status !== 0) {
		return {
			ok: false,
			baseBranch,
			branch: record.branch,
			error: (createRes.stderr || createRes.stdout || "gh pr create failed").trim(),
		};
	}

	const prUrl = (createRes.stdout || "")
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l.startsWith("http"))
		.pop();

	return {
		ok: true,
		prUrl: prUrl || (createRes.stdout || "").trim(),
		alreadyExisted: false,
		baseBranch,
		branch: record.branch,
	};
}
