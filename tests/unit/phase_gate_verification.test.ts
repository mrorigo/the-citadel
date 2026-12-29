import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pearl, PearlsClient } from "../../src/core/pearls";
import { GoalRunner } from "../../src/services/goal-runner";
import type { WorkflowEngine } from "../../src/services/workflow-engine";
import { WorktreeManager } from "../../src/services/worktree-manager";

function git(cwd: string, args: string[]) {
	const res = spawnSync("git", args, { cwd, encoding: "utf-8" });
	if (res.status !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
	}
	return res.stdout.trim();
}

function makeMockPearls() {
	let seq = 1;
	const store = new Map<string, Pearl>();
	const deps = new Map<string, string[]>();

	const client = {
		create: async (title: string, opts: Record<string, any> = {}): Promise<Pearl> => {
			const id = `prl-test-${seq++}`;
			const pearl: Pearl = {
				id,
				title,
				status: "open",
				priority: opts.priority ?? 2,
				type: opts.type,
				parent: opts.parent,
				assignee: opts.assignee,
				description: opts.description,
				labels: opts.labels ? [...opts.labels] : [],
				context: opts.context ? { ...opts.context } : {},
				created_at: new Date().toISOString(),
				updated_at: new Date().toISOString(),
			};
			store.set(id, pearl);
			return pearl;
		},
		get: async (id: string): Promise<Pearl> => {
			const p = store.get(id);
			if (!p) throw new Error(`Not found: ${id}`);
			return { ...p, blockers: deps.get(id) || [] };
		},
		getAll: async (): Promise<Pearl[]> => Array.from(store.values()),
		update: async (id: string, patch: Record<string, any>): Promise<Pearl> => {
			const p = store.get(id)!;
			let labels = patch.labels ? [...patch.labels] : [...(p.labels || [])];
			if (Array.isArray(patch.remove_labels)) {
				labels = labels.filter((l) => !patch.remove_labels.includes(l));
			}
			const next: Pearl = {
				...p,
				...(patch.status ? { status: patch.status } : {}),
				...(patch.context ? { context: patch.context } : {}),
				labels,
			};
			store.set(id, next);
			return next;
		},
		addDependency: async (childId: string, blockerId: string) => {
			const list = deps.get(childId) || [];
			list.push(blockerId);
			deps.set(childId, list);
		},
	};

	return { client: client as unknown as PearlsClient, store, deps };
}

describe("Active Phase Integration Gate (step:verify_phase) & Clean-Checkout Verification", () => {
	let rootDir: string;
	let repoDir: string;
	let worktreesDir: string;
	let manager: WorktreeManager;

	beforeEach(() => {
		rootDir = mkdtempSync(join(tmpdir(), "citadel-phase-gate-"));
		repoDir = join(rootDir, "repo");
		worktreesDir = join(rootDir, "worktrees");
		mkdirSync(repoDir, { recursive: true });
		git(repoDir, ["init", "-b", "main"]);
		git(repoDir, ["config", "user.email", "test@citadel.local"]);
		git(repoDir, ["config", "user.name", "Citadel Test"]);
		writeFileSync(join(repoDir, ".gitignore"), "untracked_dep/\n", "utf-8");
		writeFileSync(join(repoDir, "README.md"), "# Demo\n", "utf-8");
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

	test("expandPhase attaches an active step:verify_phase audit depending on leaf tickets, and remediation creates Round 2", async () => {
		const { client, store, deps } = makeMockPearls();
		const runner = new GoalRunner(client, {} as WorkflowEngine, manager);

		const created = await runner.createStaggeredGoal({
			title: "Demo App",
			isolation: "worktree",
			commands: { test: "echo ok" },
			phases: [
				{
					key: "p1",
					title: "Core API",
					scope: "Build core API",
					exitCriteria: "Endpoints wired end to end",
				},
			],
		});

		const planId = created.phaseIds.p1!.planId;
		const gateId = created.phaseIds.p1!.gateId;

		const expanded = await runner.expandPhase({
			planPearlId: planId,
			tickets: [
				{ key: "t1", title: "Add handler", description: "Handler" },
				{ key: "t2", title: "Wire route", description: "Route", dependsOn: ["t1"] },
			],
		});

		const verifyId = expanded.ticketIds["verify:p1"]!;
		expect(verifyId).toBeDefined();
		const verifyPearl = store.get(verifyId)!;
		expect(verifyPearl.labels).toContain("step:verify_phase");
		expect(verifyPearl.parent).toBe(gateId);
		// Depends only on leaf ticket t2 (not t1)
		expect(deps.get(verifyId)).toEqual([expanded.ticketIds.t2]);
		// Gate no longer awaiting expansion
		expect(store.get(gateId)!.labels).not.toContain("phase:awaiting-expansion");

		// Simulate remediation expansion from verifyPearl
		const remediated = await runner.expandPhase({
			planPearlId: verifyId,
			tickets: [{ key: "rem1", title: "Wire missing config flag", description: "Fix wiring" }],
		});
		const verifyRound2Id = remediated.ticketIds["verify:p1"]!;
		const verifyRound2 = store.get(verifyRound2Id)!;
		expect(verifyRound2.title).toContain("Round 2");
		expect(verifyRound2.labels).toContain("step:verify_phase");
		expect(deps.get(verifyRound2Id)).toEqual([remediated.ticketIds.rem1]);
	});

	test("verifyBranchInCleanCheckout catches tests that rely on gitignored worktree-only files", () => {
		const wt = manager.provision("prl-goal-clean", "clean-test");
		// Create a gitignored file ONLY in the worktree (simulating untracked node_modules)
		mkdirSync(join(wt.path, "untracked_dep"), { recursive: true });
		writeFileSync(join(wt.path, "untracked_dep", "bin"), "present", "utf-8");

		// Commit a test script that requires untracked_dep/bin
		writeFileSync(join(wt.path, "check.sh"), "test -f untracked_dep/bin\n", "utf-8");
		git(wt.path, ["add", "check.sh"]);
		git(wt.path, ["commit", "-m", "add check"]);

		// Clean checkout has no untracked_dep/bin -> fails!
		const failRes = manager.verifyBranchInCleanCheckout(wt.branch, "sh check.sh");
		expect(failRes.ok).toBe(false);

		// A self-contained check passes in clean checkout
		const passRes = manager.verifyBranchInCleanCheckout(wt.branch, "test -f README.md");
		expect(passRes.ok).toBe(true);
	});
});
