import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "../../src/config/schema";
import type { Pearl, PearlStatus, PearlsClient } from "../../src/core/pearls";
import { WorkQueue } from "../../src/core/queue";
import { DaemonServer } from "../../src/daemon/server";
import { Conductor } from "../../src/services/conductor";
import { GoalRunner, validateGoalDag } from "../../src/services/goal-runner";
import type { WorkflowEngine } from "../../src/services/workflow-engine";
import { WorktreeManager } from "../../src/services/worktree-manager";

function createInMemoryPearls(): PearlsClient & {
	store: Map<string, Pearl>;
	deps: Array<[string, string]>;
} {
	const store = new Map<string, Pearl>();
	const deps: Array<[string, string]> = [];
	let seq = 1;
	const now = () => new Date().toISOString();

	const mock = {
		store,
		deps,
		async create(title: string, opts: any = {}) {
			const id = `prl-g-${seq++}`;
			const pearl: Pearl = {
				id,
				title,
				description: opts.description || "",
				status: "open",
				priority: opts.priority ?? 2,
				type: opts.type,
				parent: opts.parent,
				assignee: opts.assignee,
				labels: opts.labels || [],
				blockers: [],
				context: opts.context || {},
				created_at: now(),
				updated_at: now(),
			};
			store.set(id, pearl);
			return pearl;
		},
		async get(id: string) {
			const p = store.get(id);
			if (!p) throw new Error(`Pearl not found: ${id}`);
			return p;
		},
		async getAll() {
			return Array.from(store.values());
		},
		async list(status?: PearlStatus) {
			return Array.from(store.values()).filter((p) => !status || p.status === status);
		},
		async ready() {
			return Array.from(store.values()).filter((p) => p.status === "open");
		},
		async update(id: string, updates: any) {
			const cur = store.get(id);
			if (!cur) throw new Error(`Pearl not found: ${id}`);
			const next: Pearl = {
				...cur,
				...updates,
				context: updates.context ?? cur.context,
				updated_at: now(),
			};
			store.set(id, next);
			return next;
		},
		async addComment() {},
		async listComments() {
			return [];
		},
		async addDependency(childId: string, blockerId: string) {
			deps.push([childId, blockerId]);
			const cur = store.get(childId);
			if (cur) {
				cur.blockers = Array.from(new Set([...(cur.blockers || []), blockerId]));
			}
		},
		async sync() {},
		async doctor() {
			return true;
		},
	};
	return mock as unknown as PearlsClient & {
		store: Map<string, Pearl>;
		deps: Array<[string, string]>;
	};
}

describe("GoalRunner DAG Validation, Shared Worktree & From-Plan Compilation", () => {
	let tempRoot: string;
	let repoDir: string;
	let worktrees: WorktreeManager;
	let pearls: PearlsClient & { store: Map<string, Pearl>; deps: Array<[string, string]> };
	let mockEngine: WorkflowEngine;

	beforeEach(() => {
		tempRoot = mkdtempSync(join(tmpdir(), "citadel-goal-plan-"));
		repoDir = join(tempRoot, "repo");
		spawnSync("git", ["init", "-b", "main", repoDir]);
		spawnSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
		spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
		writeFileSync(join(repoDir, "README.md"), "# Seed\n");
		spawnSync("git", ["add", "."], { cwd: repoDir });
		spawnSync("git", ["commit", "-m", "init"], { cwd: repoDir });

		pearls = createInMemoryPearls();
		worktrees = new WorktreeManager({
			repoRoot: repoDir,
			worktreesRoot: join(tempRoot, "worktrees"),
			dbPath: join(tempRoot, "worktrees.sqlite"),
			basePort: 4700,
		});
		mockEngine = {
			init: async () => {},
			instantiateFormula: async (f: string) => `mol-${f}`,
		} as unknown as WorkflowEngine;
	});

	afterEach(() => {
		worktrees.close();
		rmSync(tempRoot, { recursive: true, force: true });
	});

	test("validateGoalDag rejects duplicate keys, missing deps, and cycles", () => {
		expect(() => validateGoalDag([{ key: "a" }, { key: "a" }])).toThrow(/Duplicate/);
		expect(() => validateGoalDag([{ key: "a", dependsOn: ["missing"] }])).toThrow(/unknown/);
		expect(() => validateGoalDag([{ key: "a", dependsOn: ["a"] }])).toThrow(/itself/);
		expect(() =>
			validateGoalDag([
				{ key: "a", dependsOn: ["b"] },
				{ key: "b", dependsOn: ["a"] },
			]),
		).toThrow(/cycle/i);
		expect(() =>
			validateGoalDag([
				{ key: "scaffold" },
				{ key: "api", dependsOn: ["scaffold"] },
				{ key: "ui", dependsOn: ["scaffold"] },
			]),
		).not.toThrow();
	});

	test("createGoal provisions shared worktree, attaches proofs, and appends integrate step", async () => {
		const runner = new GoalRunner(pearls, mockEngine, worktrees);
		const res = await runner.createGoal({
			title: "WebhookRelay v1",
			description: "Build from PRD",
			isolation: "worktree",
			autonomyPreset: "strict-review",
			appendIntegrateStep: true,
			tickets: [
				{
					key: "scaffold",
					title: "Scaffold repo",
					description: "Init package.json and tests",
					proofs: [{ kind: "command", label: "tests", command: "bun test" }],
				},
				{
					key: "api",
					title: "Build HTTP API",
					dependsOn: ["scaffold"],
					affectedFiles: ["src/api.ts"],
				},
				{
					key: "cli",
					title: "Build CLI",
					dependsOn: ["scaffold"],
				},
			],
		});

		expect(res.worktree).toBeDefined();
		expect(existsSync(res.worktree!.path)).toBe(true);
		expect(res.ticketIds.integrate).toBeDefined();

		const scaffoldPearl = await pearls.get(res.ticketIds.scaffold!);
		expect(scaffoldPearl.context?.autonomy_preset).toBe("strict-review");
		expect((scaffoldPearl.context?.required_proofs as any[])[0]?.command).toBe("bun test");
		expect(scaffoldPearl.context?.worktree_branch).toBe(res.worktree!.branch);

		const integratePearl = await pearls.get(res.ticketIds.integrate!);
		expect(integratePearl.assignee).toBe("integrator");
		expect(integratePearl.blockers).toContain(res.ticketIds.api!);
		expect(integratePearl.blockers).toContain(res.ticketIds.cli!);
		expect(integratePearl.blockers).not.toContain(res.ticketIds.scaffold!);
	});

	test("POST /api/goals/from-plan seeds Brain + AGENTS.md and dispatches Goal from architect output", async () => {
		const queue = new WorkQueue(join(tempRoot, "queue.sqlite"));
		const config = ConfigSchema.parse({
			providers: { ollama: { baseURL: "http://127.0.0.1:11434/v1", apiKey: "ollama" } },
			agents: {
				worker: { provider: "ollama", model: "llama3:8b", minWorkers: 0, maxWorkers: 1 },
				gatekeeper: { provider: "ollama", model: "llama3:8b", minWorkers: 0, maxWorkers: 1 },
			},
			pearls: { path: ".pearls", binary: "prl", autoSync: false },
		});
		const conductor = new Conductor(pearls, queue, config);
		const server = new DaemonServer({
			conductor,
			pearls,
			queue,
			workflowEngine: mockEngine,
			worktrees,
			brainRootDir: repoDir,
			host: "127.0.0.1",
			port: 0,
		});
		const started = server.start();

		try {
			const planPearl = await pearls.create("Architect Plan: Demo");
			await pearls.update(planPearl.id, {
				status: "review",
				output: {
					title: "Demo App",
					summary: "Build demo app from PRD",
					stack: "bun-typescript",
					commands: { test: "bun test", typecheck: "bunx tsc --noEmit" },
					architecture_md: "# Demo App Architecture\n\nModular Bun service.",
					tickets: [
						{
							key: "core",
							title: "Build core module",
							description: "Core logic",
							dependsOn: [],
							proofs: ["bun test"],
						},
						{
							key: "cli",
							title: "Build CLI",
							description: "CLI entrypoint",
							dependsOn: ["core"],
						},
						{
							key: "skipped",
							title: "Optional extras",
							dependsOn: ["core"],
						},
					],
				},
			});

			const res = await fetch(`${started.url}/api/goals/from-plan`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					pearlId: planPearl.id,
					selectedKeys: ["core", "cli"],
					isolation: "worktree",
					appendIntegrateStep: true,
					seedBrain: true,
					seedAgentsMd: true,
				}),
			});
			expect(res.status).toBe(201);
			const json = (await res.json()) as {
				goalId: string;
				ticketIds: Record<string, string>;
				seededBrainPath?: string;
				seededAgentsMd?: boolean;
			};
			expect(json.goalId).toBeTruthy();
			expect(Object.keys(json.ticketIds).sort()).toEqual(["cli", "core", "integrate"]);
			expect(json.seededBrainPath).toBeTruthy();
			expect(existsSync(json.seededBrainPath!)).toBe(true);
			expect(json.seededAgentsMd).toBe(true);
			expect(readFileSync(join(repoDir, "AGENTS.md"), "utf-8")).toContain("bun test");

			const updatedPlan = await pearls.get(planPearl.id);
			expect(updatedPlan.status).toBe("done");
			expect(updatedPlan.context?.dispatched_goal_id).toBe(json.goalId);
		} finally {
			server.stop();
			queue.close();
		}
	});
});
