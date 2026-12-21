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
		expect(wt1.branch).toContain("sisyphus/jwt-auth");

		const envContent = readFileSync(join(wt1.path, ".env.worktree"), "utf-8");
		expect(envContent).toContain("PORT=4500");
		expect(envContent).toContain("SISYPHUS_MOLECULE_ID=mol-1001");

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
});
