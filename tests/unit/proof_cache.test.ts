import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCleanTreeSha, ProofCache } from "../../src/core/proof-cache";
import { normalizeTicketProofs } from "../../src/daemon/routes/workflows";

function git(cwd: string, args: string[]) {
	const res = spawnSync("git", args, { cwd, encoding: "utf-8" });
	if (res.status !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
	}
	return res.stdout.trim();
}

describe("O1: Mechanical ProofRunner & Tree-SHA Cache", () => {
	let rootDir: string;
	let repoDir: string;
	let cache: ProofCache;

	beforeEach(() => {
		rootDir = mkdtempSync(join(tmpdir(), "citadel-proof-cache-"));
		repoDir = join(rootDir, "repo");
		mkdirSync(repoDir, { recursive: true });
		git(repoDir, ["init", "-b", "main"]);
		git(repoDir, ["config", "user.email", "test@citadel.local"]);
		git(repoDir, ["config", "user.name", "Citadel Test"]);
		writeFileSync(join(repoDir, "app.txt"), "v1\n", "utf-8");
		git(repoDir, ["add", "."]);
		git(repoDir, ["commit", "-m", "initial"]);

		cache = new ProofCache(repoDir, { dbPath: join(rootDir, "proof-cache.sqlite") });
	});

	afterEach(() => {
		cache.close();
		rmSync(rootDir, { recursive: true, force: true });
	});

	test("caches passing command proofs on a clean Git tree and invalidates when tree changes", () => {
		const counterFile = join(rootDir, "runs.txt");
		const cmd = `echo run >> ${JSON.stringify(counterFile)} && echo ok`;

		// First run: executes command and caches on tree SHA
		const r1 = cache.runCommandProof(repoDir, "Unit tests", cmd);
		expect(r1.ok).toBe(true);
		expect(r1.cached).toBe(false);
		expect(r1.treeSha).not.toBeNull();
		expect(readFileSync(counterFile, "utf-8").trim().split("\n").length).toBe(1);

		// Second run on identical clean tree: instant cache hit, command not re-executed
		const r2 = cache.runCommandProof(repoDir, "Unit tests", cmd);
		expect(r2.ok).toBe(true);
		expect(r2.cached).toBe(true);
		expect(r2.treeSha).toBe(r1.treeSha);
		expect(readFileSync(counterFile, "utf-8").trim().split("\n").length).toBe(1);

		// Commit a change -> tree SHA changes -> cache miss, command re-executes
		writeFileSync(join(repoDir, "app.txt"), "v2\n", "utf-8");
		git(repoDir, ["add", "app.txt"]);
		git(repoDir, ["commit", "-m", "update"]);

		const r3 = cache.runCommandProof(repoDir, "Unit tests", cmd);
		expect(r3.ok).toBe(true);
		expect(r3.cached).toBe(false);
		expect(r3.treeSha).not.toBe(r1.treeSha);
		expect(readFileSync(counterFile, "utf-8").trim().split("\n").length).toBe(2);
	});

	test("bypasses cache when worktree is dirty and ignores .env.worktree", () => {
		writeFileSync(join(repoDir, ".env.worktree"), "PORT=4200\n", "utf-8");
		expect(getCleanTreeSha(repoDir)).not.toBeNull();

		writeFileSync(join(repoDir, "app.txt"), "dirty\n", "utf-8");
		expect(getCleanTreeSha(repoDir)).toBeNull();

		const r = cache.runCommandProof(repoDir, "Dirty check", "echo dirty-ok");
		expect(r.ok).toBe(true);
		expect(r.cached).toBe(false);
		expect(r.treeSha).toBeNull();
	});

	test("does not cache failures and stops on first failing required proof", () => {
		const summary = cache.runRequiredCommandProofs(repoDir, [
			{ kind: "command", label: "Pass step", command: "echo pass" },
			{ kind: "command", label: "Fail step", command: "echo boom >&2 && exit 1" },
			{ kind: "command", label: "Skipped step", command: "echo should-not-run" },
		]);

		expect(summary.allPassed).toBe(false);
		expect(summary.results.length).toBe(2);
		expect(summary.results[0]!.ok).toBe(true);
		expect(summary.results[1]!.ok).toBe(false);
		expect(summary.results[1]!.exitCode).toBe(1);
		expect(summary.results[1]!.output).toContain("boom");

		// Passing step was cached, failing step was NOT cached
		expect(cache.lookup(summary.treeSha!, "echo pass")).not.toBeNull();
		expect(cache.lookup(summary.treeSha!, "echo boom >&2 && exit 1")).toBeNull();
	});

	test("normalizeTicketProofs accepts object maps, arrays, and Goal commands fallback", () => {
		const fromObj = normalizeTicketProofs({
			test: "cargo test --workspace",
			lint: "cargo clippy --workspace",
		});
		expect(fromObj).toEqual([
			{ kind: "command", label: "test", command: "cargo test --workspace", required: true },
			{ kind: "command", label: "lint", command: "cargo clippy --workspace", required: true },
		]);

		const fromFallback = normalizeTicketProofs(undefined, { typecheck: "cargo check" });
		expect(fromFallback).toEqual([
			{ kind: "command", label: "typecheck", command: "cargo check", required: true },
		]);
	});
});
