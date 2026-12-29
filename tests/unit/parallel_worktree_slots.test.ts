import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pearl } from "../../src/core/pearls";
import { canRunInParallelWith } from "../../src/services/conductor";
import { WorktreeManager } from "../../src/services/worktree-manager";

function git(cwd: string, args: string[]) {
	const res = spawnSync("git", args, { cwd, encoding: "utf-8" });
	if (res.status !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
	}
	return res.stdout.trim();
}

function makePearl(id: string, affectedFiles?: string[]): Pearl {
	return {
		id,
		title: `Ticket ${id}`,
		status: "open",
		priority: 2,
		created_at: new Date().toISOString(),
		updated_at: new Date().toISOString(),
		context: affectedFiles ? { affected_files: affectedFiles } : {},
	};
}

describe("O1: Parallel Warm Worktree Slots & Disjoint Scheduler", () => {
	let rootDir: string;
	let repoDir: string;
	let worktreesDir: string;
	let manager: WorktreeManager;

	beforeEach(() => {
		rootDir = mkdtempSync(join(tmpdir(), "citadel-slots-"));
		repoDir = join(rootDir, "repo");
		worktreesDir = join(rootDir, "worktrees");
		mkdirSync(repoDir, { recursive: true });
		git(repoDir, ["init", "-b", "main"]);
		git(repoDir, ["config", "user.email", "test@citadel.local"]);
		git(repoDir, ["config", "user.name", "Citadel Test"]);
		writeFileSync(join(repoDir, "README.md"), "# Seed\n", "utf-8");
		writeFileSync(join(repoDir, ".gitignore"), "target/\n", "utf-8");
		git(repoDir, ["add", "."]);
		git(repoDir, ["commit", "-m", "initial"]);

		manager = new WorktreeManager({
			repoRoot: repoDir,
			worktreesRoot: worktreesDir,
			dbPath: join(rootDir, "worktrees.sqlite"),
		});
	});

	afterEach(() => {
		manager.close();
		rmSync(rootDir, { recursive: true, force: true });
	});

	test("canRunInParallelWith allows disjoint leaf files and blocks overlapping or manifest-touching tickets", () => {
		const jestTicket = makePearl("prl-1", ["crates/engine/src/execution/jest.rs"]);
		const pytestTicket = makePearl("prl-2", ["crates/engine/src/execution/pytest.rs"]);
		const overlappingTicket = makePearl("prl-3", ["crates/engine/src/execution/jest.rs"]);
		const dirOverlapTicket = makePearl("prl-4", ["crates/engine/src/execution"]);
		const manifestTicket = makePearl("prl-5", ["Cargo.toml", "crates/engine/src/execution/cargo.rs"]);
		const undeclaredTicket = makePearl("prl-6");

		expect(canRunInParallelWith(pytestTicket, [jestTicket])).toBe(true);
		expect(canRunInParallelWith(overlappingTicket, [jestTicket])).toBe(false);
		expect(canRunInParallelWith(dirOverlapTicket, [jestTicket])).toBe(false);
		expect(canRunInParallelWith(manifestTicket, [jestTicket])).toBe(false);
		expect(canRunInParallelWith(undeclaredTicket, [jestTicket])).toBe(false);
		expect(canRunInParallelWith(pytestTicket, [undeclaredTicket])).toBe(false);
	});

	test("runs 2 parallel slots, lands both cleanly via rebase+ff onto Goal branch, and preserves warm build cache", async () => {
		const goalWt = manager.provision("prl-goal-1", "trifle-1");

		const slot1 = manager.acquireTaskSlot("prl-goal-1", "prl-task-a", 2);
		const slot2 = manager.acquireTaskSlot("prl-goal-1", "prl-task-b", 2);
		expect(slot1).not.toBeNull();
		expect(slot2).not.toBeNull();
		expect(slot1!.path).not.toBe(slot2!.path);
		// Pool limit of 2 slots prevents a 3rd concurrent lease
		expect(manager.acquireTaskSlot("prl-goal-1", "prl-task-c", 2)).toBeNull();

		// Simulate warm gitignored build cache inside slot1
		mkdirSync(join(slot1!.path, "target"), { recursive: true });
		writeFileSync(join(slot1!.path, "target", "cache.bin"), "warm", "utf-8");

		// Both workers commit disjoint files concurrently
		writeFileSync(join(slot1!.path, "jest.rs"), "pub fn jest() {}\n", "utf-8");
		git(slot1!.path, ["add", "jest.rs"]);
		git(slot1!.path, ["commit", "-m", "add jest"]);

		writeFileSync(join(slot2!.path, "pytest.rs"), "pub fn pytest() {}\n", "utf-8");
		git(slot2!.path, ["add", "pytest.rs"]);
		git(slot2!.path, ["commit", "-m", "add pytest"]);

		// Land slot1 (fast-forward) and slot2 (rebased onto new goal HEAD + fast-forward)
		const land1 = await manager.landTaskSlot("prl-task-a");
		expect(land1.ok).toBe(true);
		expect(land1.mode).toBe("landed");
		expect(land1.rebased).toBe(false);

		const land2 = await manager.landTaskSlot("prl-task-b");
		expect(land2.ok).toBe(true);
		expect(land2.mode).toBe("landed");
		expect(land2.rebased).toBe(true);

		// Goal integration worktree now contains BOTH files
		expect(readFileSync(join(goalWt.path, "jest.rs"), "utf-8")).toContain("pub fn jest");
		expect(readFileSync(join(goalWt.path, "pytest.rs"), "utf-8")).toContain("pub fn pytest");

		// Acquiring a 3rd task reuses warm slot1 AND preserves gitignored target/cache.bin!
		const slot3 = manager.acquireTaskSlot("prl-goal-1", "prl-task-c", 2);
		expect(slot3).not.toBeNull();
		expect(slot3!.path).toBe(slot1!.path);
		expect(existsSync(join(slot3!.path, "target", "cache.bin"))).toBe(true);
		expect(existsSync(join(slot3!.path, "pytest.rs"))).toBe(true);
	});

	test("detects rebase conflicts on landing, aborts cleanly, and keeps the slot leased for worker resolution", async () => {
		manager.provision("prl-goal-2", "conflict-test");
		const slot1 = manager.acquireTaskSlot("prl-goal-2", "prl-c1", 2)!;
		const slot2 = manager.acquireTaskSlot("prl-goal-2", "prl-c2", 2)!;

		writeFileSync(join(slot1.path, "README.md"), "# Version A\n", "utf-8");
		git(slot1.path, ["add", "README.md"]);
		git(slot1.path, ["commit", "-m", "edit A"]);

		writeFileSync(join(slot2.path, "README.md"), "# Version B\n", "utf-8");
		git(slot2.path, ["add", "README.md"]);
		git(slot2.path, ["commit", "-m", "edit B"]);

		const land1 = await manager.landTaskSlot("prl-c1");
		expect(land1.ok).toBe(true);

		const land2 = await manager.landTaskSlot("prl-c2");
		expect(land2.ok).toBe(false);
		expect(land2.mode).toBe("conflict");
		expect(land2.conflictingFiles).toContain("README.md");
		// Slot remains leased to prl-c2 so worker can resolve in-place
		expect(manager.getTaskSlot("prl-c2")).not.toBeNull();
	});
});
