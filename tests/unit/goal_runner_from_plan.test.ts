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
				status: opts.status || "open",
				priority: opts.priority ?? 2,
				type: opts.type,
				parent: opts.parent,
				assignee: opts.assignee,
				labels: opts.labels || [],
				blockers: [],
				context: opts.context || {},
				output: opts.output,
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
			let labels = updates.labels ?? cur.labels ?? [];
			if (Array.isArray(updates.remove_labels) && updates.remove_labels.length > 0) {
				const rm = new Set(updates.remove_labels);
				labels = labels.filter((l: string) => !rm.has(l));
			}
			const next: Pearl = {
				...cur,
				...updates,
				labels,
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

	test("submit_work rejects empty or malformed output when context.output_schema is present", async () => {
		const queue = new WorkQueue(join(tempRoot, "queue-schema.sqlite"));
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
			const planPearl = await pearls.create("Architect Plan: Schema Check", {
				context: {
					output_schema: {
						type: "object",
						required: ["title", "tickets"],
						properties: {
							title: { type: "string" },
							tickets: {
								type: "array",
								minItems: 1,
								items: { type: "object", required: ["key", "title", "description"] },
							},
						},
					},
				},
			});
			await pearls.update(planPearl.id, { status: "in_progress" });

			// Empty output rejected
			const badRes = await fetch(`${started.url}/mcp?mode=worker`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: {
						name: "submit_work",
						arguments: { pearlId: planPearl.id, summary: "Done", output: {} },
					},
				}),
			});
			const badJson = (await badRes.json()) as { error?: { message: string }; result?: { isError?: boolean; content?: Array<{ text: string }> } };
			const errText = badJson.error?.message || badJson.result?.content?.[0]?.text || "";
			expect(errText).toContain("missing required fields");

			// Valid output accepted
			const goodRes = await fetch(`${started.url}/mcp?mode=worker`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 2,
					method: "tools/call",
					params: {
						name: "submit_work",
						arguments: {
							pearlId: planPearl.id,
							summary: "Valid plan",
							output: {
								title: "Trifle",
								tickets: [{ key: "scaffold", title: "Scaffold", description: "Init crate" }],
							},
						},
					},
				}),
			});
			expect(goodRes.status).toBe(200);
			const updated = await pearls.get(planPearl.id);
			expect(updated.status).toBe("verify");
		} finally {
			server.stop();
			queue.close();
		}
	});

	test("staggered roadmap creates gated phases and expand-phase spawns child tickets on shared worktree", async () => {
		const queue = new WorkQueue(join(tempRoot, "queue-staggered.sqlite"));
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
			const roadmapPearl = await pearls.create("Architect Roadmap: Trifle", {
				status: "done",
				output: {
					title: "Trifle Staggered",
					summary: "Build Trifle in two phases",
					stack: "rust",
					commands: { test: "cargo test --workspace" },
					architecture_md: "# Architecture\n\nModular Rust engine.",
					phases: [
						{
							key: "phase-1-bootstrap",
							title: "Workspace Bootstrap",
							spec_sections: ["§1-§3"],
							scope: "Create Cargo workspace and smoke test.",
							dependsOn: [],
							exit_criteria: "cargo test passes",
						},
						{
							key: "phase-2-git",
							title: "Git Snapshot Engine",
							spec_sections: ["§4-§5"],
							scope: "Implement Git snapshot acquisition.",
							dependsOn: ["phase-1-bootstrap"],
							exit_criteria: "Git fixture tests pass",
						},
					],
				},
			});

			const roadmapRes = await fetch(`${started.url}/api/goals/from-plan`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					pearlId: roadmapPearl.id,
					isolation: "worktree",
					appendIntegrateStep: true,
				}),
			});
			expect(roadmapRes.status).toBe(201);
			const roadmapJson = (await roadmapRes.json()) as {
				goalId: string;
				staggered: boolean;
				phaseIds: Record<string, { planId: string; gateId: string }>;
				ticketIds: Record<string, string>;
			};
			expect(roadmapJson.staggered).toBe(true);
			const p1 = roadmapJson.phaseIds["phase-1-bootstrap"]!;
			const p2 = roadmapJson.phaseIds["phase-2-git"]!;
			expect(p1.planId).toBeTruthy();
			expect(p1.gateId).toBeTruthy();

			const p1Gate = await pearls.get(p1.gateId);
			expect(p1Gate.labels).toContain("phase:awaiting-expansion");
			expect(p1Gate.blockers).toContain(p1.planId);

			const p2Plan = await pearls.get(p2.planId);
			expect(p2Plan.blockers).toContain(p1.gateId);

			// Simulate Phase 1 architect completing with 2 surgical tickets
			await pearls.update(p1.planId, {
				status: "done",
				output: {
					title: "Phase 1 Tickets",
					summary: "Two small slices",
					tickets: [
						{
							key: "cargo-init",
							title: "Init Cargo workspace",
							description: "Create Cargo.toml and smoke test",
							dependsOn: [],
						},
						{
							key: "model-types",
							title: "Add core model types",
							description: "Define Report and Finding DTOs",
							dependsOn: ["cargo-init"],
						},
					],
				},
			});

			// Gate must NOT auto-close before expansion
			expect(await conductor.tryAutoCloseContainer(await pearls.get(p1.gateId))).toBe(false);

			// Expand Phase 1
			const expandRes = await fetch(`${started.url}/api/goals/expand-phase`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ pearlId: p1.planId }),
			});
			expect(expandRes.status).toBe(201);
			const expandJson = (await expandRes.json()) as {
				goalId: string;
				gateId: string;
				ticketIds: Record<string, string>;
			};
			expect(expandJson.goalId).toBe(roadmapJson.goalId);
			expect(expandJson.gateId).toBe(p1.gateId);

			const cargoTicket = await pearls.get(expandJson.ticketIds["cargo-init"]!);
			const modelTicket = await pearls.get(expandJson.ticketIds["model-types"]!);
			expect(cargoTicket.parent).toBe(p1.gateId);
			expect(cargoTicket.context?.worktree_molecule_id).toBe(roadmapJson.goalId);
			expect(modelTicket.blockers).toContain(cargoTicket.id);

			const p1GateAfter = await pearls.get(p1.gateId);
			expect(p1GateAfter.labels).not.toContain("phase:awaiting-expansion");
		} finally {
			server.stop();
			queue.close();
		}
	});
});
