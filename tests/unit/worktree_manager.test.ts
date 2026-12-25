import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorktreeManager } from "../../src/services/worktree-manager";

describe("WorktreeManager", () => {
	let tempRoot: string;
	let repoDir: string;
	let worktreesDir: string;
	let manager: WorktreeManager;

	beforeEach(() => {
		tempRoot = mkdtempSync(join(tmpdir(), "citadel-wt-test-"));
		repoDir = join(tempRoot, "my-repo");
		worktreesDir = join(tempRoot, "worktrees");

		spawnSync("git", ["init", "-b", "main", repoDir]);
		spawnSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
		spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
		writeFileSync(join(repoDir, "README.md"), "# Test\n");
		spawnSync("git", ["add", "."], { cwd: repoDir });
		spawnSync("git", ["commit", "-m", "init"], { cwd: repoDir });

		manager = new WorktreeManager({
			repoRoot: repoDir,
			worktreesRoot: worktreesDir,
			dbPath: join(tempRoot, "worktrees.sqlite"),
			basePort: 4500,
		});
	});

	afterEach(() => {
		manager.close();
		rmSync(tempRoot, { recursive: true, force: true });
	});

	test("provisions isolated worktrees with unique ports and .env.worktree", () => {
		const wt1 = manager.provision("mol-1001", "JWT Auth");
		const wt2 = manager.provision("mol-1002", "CSV Export");

		expect(existsSync(wt1.path)).toBe(true);
		expect(existsSync(wt2.path)).toBe(true);
		expect(wt1.path).not.toBe(wt2.path);
		expect(wt1.port).toBe(4500);
		expect(wt2.port).toBe(4501);
		expect(wt1.branch).toContain("citadel/jwt-auth");

		const envContent = readFileSync(join(wt1.path, ".env.worktree"), "utf-8");
		expect(envContent).toContain("PORT=4500");
		expect(envContent).toContain("CITADEL_MOLECULE_ID=mol-1001");

		// Idempotent re-provision returns same record
		const wt1Again = manager.provision("mol-1001", "JWT Auth");
		expect(wt1Again.path).toBe(wt1.path);
		expect(wt1Again.port).toBe(4500);
	});

	test("cleans up worktree and runs gc on orphaned entries", () => {
		const wt1 = manager.provision("mol-2001", "Cleanup Test");
		expect(existsSync(wt1.path)).toBe(true);

		const cleaned = manager.cleanup("mol-2001");
		expect(cleaned).toBe(true);
		expect(existsSync(wt1.path)).toBe(false);
		expect(manager.get("mol-2001")?.status).toBe("cleaned");

		// Create second worktree, delete directory manually to simulate orphan, then GC
		const wt2 = manager.provision("mol-2002", "Orphan Test");
		rmSync(wt2.path, { recursive: true, force: true });

		const dry = manager.gc({ dryRun: true });
		expect(dry.pruned).toContain("mol-2002");
		expect(manager.get("mol-2002")?.status).toBe("active");

		const real = manager.gc({ dryRun: false });
		expect(real.pruned).toContain("mol-2002");
		expect(manager.get("mol-2002")?.status).toBe("cleaned");
	});

	test("reports integration status and lands locally via fast-forward with cleanup", () => {
		const wt = manager.provision("mol-3001", "Local Land");
		writeFileSync(join(wt.path, "feature.txt"), "hello world\n");

		const dirtyStatus = manager.getIntegrationStatus("mol-3001");
		expect(dirtyStatus?.dirty).toBe(true);
		expect(dirtyStatus?.dirtyFiles).toContain("feature.txt");
		expect(dirtyStatus?.canFastForward).toBe(false);

		spawnSync("git", ["add", "feature.txt"], { cwd: wt.path });
		spawnSync("git", ["commit", "-m", "feat: add feature"], { cwd: wt.path });

		const cleanStatus = manager.getIntegrationStatus("mol-3001");
		expect(cleanStatus?.dirty).toBe(false);
		expect(cleanStatus?.aheadCount).toBe(1);
		expect(cleanStatus?.behindCount).toBe(0);
		expect(cleanStatus?.hasRemote).toBe(false);
		expect(cleanStatus?.canFastForward).toBe(true);

		const landed = manager.landLocal("mol-3001", { strategy: "ff-only", cleanup: true });
		expect(landed.ok).toBe(true);
		expect(landed.baseBranch).toBe("main");
		expect(landed.cleaned).toBe(true);
		expect(landed.headSha).toBeTruthy();
		expect(existsSync(wt.path)).toBe(false);
		expect(readFileSync(join(repoDir, "feature.txt"), "utf-8")).toBe("hello world\n");
	});

	test("auto-rebases onto advancing main before landing locally", () => {
		const wt = manager.provision("mol-3002", "Rebase Land");
		writeFileSync(join(wt.path, "branch-file.txt"), "from branch\n");
		spawnSync("git", ["add", "branch-file.txt"], { cwd: wt.path });
		spawnSync("git", ["commit", "-m", "feat: branch file"], { cwd: wt.path });

		// Advance main with a non-conflicting commit
		writeFileSync(join(repoDir, "main-file.txt"), "from main\n");
		spawnSync("git", ["add", "main-file.txt"], { cwd: repoDir });
		spawnSync("git", ["commit", "-m", "chore: main advance"], { cwd: repoDir });

		const status = manager.getIntegrationStatus("mol-3002");
		expect(status?.aheadCount).toBe(1);
		expect(status?.behindCount).toBe(1);
		expect(status?.canFastForward).toBe(false);

		const landed = manager.landLocal("mol-3002", { strategy: "ff-only", cleanup: true });
		expect(landed.ok).toBe(true);
		expect(existsSync(join(repoDir, "branch-file.txt"))).toBe(true);
		expect(existsSync(join(repoDir, "main-file.txt"))).toBe(true);
	});

	test("detects rebase conflict, aborts cleanly, and reports conflicted files", () => {
		const wt = manager.provision("mol-3003", "Conflict Test");
		writeFileSync(join(wt.path, "README.md"), "# Branch version\n");
		spawnSync("git", ["add", "README.md"], { cwd: wt.path });
		spawnSync("git", ["commit", "-m", "feat: branch readme"], { cwd: wt.path });

		writeFileSync(join(repoDir, "README.md"), "# Main conflicting version\n");
		spawnSync("git", ["add", "README.md"], { cwd: repoDir });
		spawnSync("git", ["commit", "-m", "chore: main readme"], { cwd: repoDir });

		const landed = manager.landLocal("mol-3003", { strategy: "ff-only", cleanup: true });
		expect(landed.ok).toBe(false);
		expect(landed.conflicted).toBe(true);
		expect(landed.conflictedFiles).toContain("README.md");
		// Worktree remains active and not stuck mid-rebase
		expect(existsSync(wt.path)).toBe(true);
		const afterStatus = manager.getIntegrationStatus("mol-3003");
		expect(afterStatus?.rebaseInProgress).toBe(false);
	});

	test("lands locally via squash strategy", () => {
		const wt = manager.provision("mol-3004", "Squash Test");
		writeFileSync(join(wt.path, "a.txt"), "a\n");
		spawnSync("git", ["add", "a.txt"], { cwd: wt.path });
		spawnSync("git", ["commit", "-m", "wip 1"], { cwd: wt.path });

		writeFileSync(join(wt.path, "b.txt"), "b\n");
		spawnSync("git", ["add", "b.txt"], { cwd: wt.path });
		spawnSync("git", ["commit", "-m", "wip 2"], { cwd: wt.path });

		const landed = manager.landLocal("mol-3004", {
			strategy: "squash",
			commitMessage: "feat: squashed work",
			cleanup: true,
		});
		expect(landed.ok).toBe(true);
		expect(landed.strategy).toBe("squash");
		expect(existsSync(join(repoDir, "a.txt"))).toBe(true);
		expect(existsSync(join(repoDir, "b.txt"))).toBe(true);
		const logRes = spawnSync("git", ["log", "-1", "--pretty=%s"], {
			cwd: repoDir,
			encoding: "utf-8",
		});
		expect(logRes.stdout.trim()).toBe("feat: squashed work");
	});
});
