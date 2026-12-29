import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { logger } from "./logger";

export interface RequiredProofSpec {
	kind?: string;
	label: string;
	command?: string;
	required?: boolean;
	cacheable?: boolean;
}

export interface CommandProofResult {
	label: string;
	command: string;
	ok: boolean;
	exitCode: number;
	output: string;
	durationMs: number;
	cached: boolean;
	treeSha: string | null;
}

export interface ProofRunSummary {
	allPassed: boolean;
	treeSha: string | null;
	results: CommandProofResult[];
}

const DEFAULT_TTL_MS = 60 * 60 * 1000; // 60 minutes
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
const MAX_OUTPUT_CHARS = 4000;

/**
 * Returns the Git tree SHA (`HEAD^{tree}`) if and only if the worktree has no
 * uncommitted tracked or untracked changes (ignoring `.env.worktree`).
 * Returns `null` when dirty or not a Git repo.
 */
export function getCleanTreeSha(workspacePath: string): string | null {
	const status = spawnSync("git", ["status", "--porcelain"], {
		cwd: workspacePath,
		encoding: "utf-8",
	});
	if (status.status !== 0) return null;

	const dirty = (status.stdout || "")
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l.length > 0 && !l.endsWith(".env.worktree"));
	if (dirty.length > 0) return null;

	const tree = spawnSync("git", ["rev-parse", "HEAD^{tree}"], {
		cwd: workspacePath,
		encoding: "utf-8",
	});
	if (tree.status !== 0) return null;
	const sha = (tree.stdout || "").trim();
	return sha.length >= 7 ? sha : null;
}

function tailOutput(stdout: string, stderr: string): string {
	const combined = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n");
	if (combined.length <= MAX_OUTPUT_CHARS) return combined;
	return `...(truncated)\n${combined.slice(-MAX_OUTPUT_CHARS)}`;
}

/**
 * Mechanical proof runner backed by a SQLite cache keyed on `(tree_sha, command)`.
 * Only Citadel itself writes to this cache, and only when the worktree is clean and
 * the command exits 0 — preventing untrusted LLM self-reports from poisoning the cache.
 */
export class ProofCache {
	private db: Database;
	private ttlMs: number;

	constructor(projectRoot: string, options: { ttlMs?: number; dbPath?: string } = {}) {
		const dbPath = options.dbPath || join(projectRoot, ".citadel", "proof-cache.sqlite");
		mkdirSync(dirname(dbPath), { recursive: true });
		this.db = new Database(dbPath);
		this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
		this.init();
	}

	private init(): void {
		this.db.run("PRAGMA journal_mode = WAL");
		this.db.run("PRAGMA busy_timeout = 5000");
		this.db.run(`
			CREATE TABLE IF NOT EXISTS proof_cache (
				tree_sha TEXT NOT NULL,
				command TEXT NOT NULL,
				exit_code INTEGER NOT NULL,
				output TEXT NOT NULL,
				duration_ms INTEGER NOT NULL,
				created_at INTEGER NOT NULL,
				PRIMARY KEY (tree_sha, command)
			)
		`);
	}

	public lookup(treeSha: string, command: string, now = Date.now()): {
		exitCode: number;
		output: string;
		durationMs: number;
		createdAt: number;
	} | null {
		const minCreatedAt = now - this.ttlMs;
		const row = this.db
			.query(
				`SELECT exit_code, output, duration_ms, created_at
				 FROM proof_cache
				 WHERE tree_sha = ? AND command = ? AND created_at >= ?`,
			)
			.get(treeSha, command.trim(), minCreatedAt) as {
			exit_code: number;
			output: string;
			duration_ms: number;
			created_at: number;
		} | null;
		if (!row || row.exit_code !== 0) return null;
		return {
			exitCode: row.exit_code,
			output: row.output,
			durationMs: row.duration_ms,
			createdAt: row.created_at,
		};
	}

	public storePass(
		treeSha: string,
		command: string,
		output: string,
		durationMs: number,
		now = Date.now(),
	): void {
		this.db.run(
			`INSERT OR REPLACE INTO proof_cache (tree_sha, command, exit_code, output, duration_ms, created_at)
			 VALUES (?, ?, 0, ?, ?, ?)`,
			[treeSha, command.trim(), output.slice(-MAX_OUTPUT_CHARS), durationMs, now],
		);
	}

	public runCommandProof(
		workspacePath: string,
		label: string,
		command: string,
		options: { cacheable?: boolean; timeoutMs?: number } = {},
	): CommandProofResult {
		const normalizedCmd = command.trim();
		const cacheable = options.cacheable !== false;
		const treeSha = cacheable ? getCleanTreeSha(workspacePath) : null;

		if (treeSha && cacheable) {
			const hit = this.lookup(treeSha, normalizedCmd);
			if (hit) {
				logger.info(
					`[ProofCache] Cache HIT for "${label}" (${normalizedCmd}) on tree ${treeSha.slice(0, 8)}`,
				);
				return {
					label,
					command: normalizedCmd,
					ok: true,
					exitCode: 0,
					output: hit.output,
					durationMs: 0,
					cached: true,
					treeSha,
				};
			}
		}

		const started = Date.now();
		const res = spawnSync(normalizedCmd, {
			cwd: workspacePath,
			shell: true,
			encoding: "utf-8",
			timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
		});
		const durationMs = Date.now() - started;
		const exitCode = res.status ?? (res.error ? 1 : 0);
		const output = res.error
			? `${res.error.message}\n${tailOutput(res.stdout || "", res.stderr || "")}`.trim()
			: tailOutput(res.stdout || "", res.stderr || "");
		const ok = exitCode === 0;

		if (ok && treeSha && cacheable) {
			this.storePass(treeSha, normalizedCmd, output, durationMs);
		}

		logger.info(
			`[ProofCache] Executed "${label}" (${normalizedCmd}) -> ${ok ? "PASS" : `FAIL(${exitCode})`} in ${durationMs}ms${treeSha ? ` [tree ${treeSha.slice(0, 8)}]` : " [dirty/uncached]"}`,
		);

		return {
			label,
			command: normalizedCmd,
			ok,
			exitCode,
			output,
			durationMs,
			cached: false,
			treeSha,
		};
	}

	public runRequiredCommandProofs(
		workspacePath: string,
		requiredProofs: RequiredProofSpec[],
		options: { timeoutMs?: number } = {},
	): ProofRunSummary {
		const commandProofs = requiredProofs.filter(
			(rp) =>
				rp.required !== false &&
				(rp.kind === "command" || !rp.kind) &&
				typeof rp.command === "string" &&
				rp.command.trim().length > 0,
		);
		const results: CommandProofResult[] = [];
		let treeSha: string | null = null;

		for (const rp of commandProofs) {
			const res = this.runCommandProof(workspacePath, rp.label, rp.command!, {
				cacheable: rp.cacheable,
				timeoutMs: options.timeoutMs,
			});
			if (res.treeSha && !treeSha) treeSha = res.treeSha;
			results.push(res);
			if (!res.ok) {
				return { allPassed: false, treeSha, results };
			}
		}

		return { allPassed: true, treeSha, results };
	}

	public close(): void {
		this.db.close();
	}
}
