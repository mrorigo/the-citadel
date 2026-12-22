import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "../../src/config/schema";
import type { CreateOptions, Pearl, PearlsClient } from "../../src/core/pearls";
import { WorkQueue } from "../../src/core/queue";
import { DaemonServer } from "../../src/daemon/server";
import { Conductor } from "../../src/services/conductor";
import { GitHubWatcher } from "../../src/services/github-watcher";
import type { WorkflowEngine } from "../../src/services/workflow-engine";
import type { WorktreeManager } from "../../src/services/worktree-manager";

class MockGoalPearls {
	public store = new Map<string, Pearl>();
	public deps: Array<{ childId: string; parentId: string }> = [];
	private seq = 1;

	async doctor() {
		return true;
	}
	async getAll() {
		return Array.from(this.store.values());
	}
	async list(status?: string) {
		return Array.from(this.store.values()).filter((p) => !status || p.status === status);
	}
	async ready() {
		return this.list("open");
	}
	async get(id: string) {
		const p = this.store.get(id);
		if (!p) throw new Error(`Not found: ${id}`);
		return p;
	}
	async create(title: string, opts: CreateOptions = {}) {
		const id = `prl-g-${this.seq++}`;
		const now = new Date().toISOString();
		const pearl: Pearl = {
			id,
			title,
			status: "open",
			priority: opts.priority ?? 2,
			parent: opts.parent,
			type: opts.type,
			description: opts.description,
			labels: opts.labels || [],
			context: opts.context || {},
			created_at: now,
			updated_at: now,
		};
		this.store.set(id, pearl);
		return pearl;
	}
	async update(id: string, changes: Partial<Pearl>) {
		const cur = await this.get(id);
		const updated: Pearl = { ...cur, ...changes, updated_at: new Date().toISOString() };
		this.store.set(id, updated);
		return updated;
	}
	async addDependency(childId: string, parentId: string) {
		this.deps.push({ childId, parentId });
		const cur = await this.get(childId);
		cur.blockers = [...(cur.blockers || []), parentId];
	}
	async addComment() {
		return "ok";
	}
	async listComments() {
		return [];
	}
}

describe("M3: Post-Verify Autonomy Gate & Goal Runs", () => {
	let tempDir: string;
	let queue: WorkQueue;
	let pearls: MockGoalPearls;
	let conductor: Conductor;
	let daemon: DaemonServer;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "citadel-m3-test-"));
		queue = new WorkQueue(join(tempDir, "queue.sqlite"));
		pearls = new MockGoalPearls();
		const config = ConfigSchema.parse({
			providers: { ollama: { baseURL: "http://localhost:11434/v1", apiKey: "ollama" } },
			agents: {
				worker: { provider: "ollama", model: "test" },
				gatekeeper: { provider: "ollama", model: "test" },
			},
			worker: { min_workers: 0, max_workers: 1 },
			gatekeeper: { min_workers: 0, max_workers: 1 },
			pearls: { path: ".pearls", binary: "prl", autoSync: false },
		});
		conductor = new Conductor(pearls as unknown as PearlsClient, queue, config);
		const mockEngine = {
			init: async () => {},
			instantiateFormula: async (formula: string, vars: Record<string, string>, parentId?: string) => {
				const p = await pearls.create(`[${formula}] ${vars.name || "task"}`, {
					parent: parentId,
					type: "task",
				});
				return p.id;
			},
		} as unknown as WorkflowEngine;

		daemon = new DaemonServer({
			conductor,
			pearls: pearls as unknown as PearlsClient,
			queue,
			workflowEngine: mockEngine,
			host: "127.0.0.1",
			port: 0,
		});
		daemon.start();
	});

	afterEach(() => {
		daemon.stop();
		queue.close();
		rmSync(tempDir, { recursive: true, force: true });
	});

	test("GitHubWatcher auto-merges safe PRs and blocks protected paths with reason", async () => {
		const safePearl = await pearls.create("Update docs", {
			context: { pr_url: "https://github.com/org/repo/pull/101" },
		});
		await pearls.update(safePearl.id, { status: "review" });

		const authPearl = await pearls.create("Refactor auth", {
			context: { pr_url: "https://github.com/org/repo/pull/102" },
		});
		await pearls.update(authPearl.id, { status: "review" });

		const mergedUrls: string[] = [];
		const cleanedMols: string[] = [];
		const mockWorktrees = {
			cleanup: (id: string) => {
				cleanedMols.push(id);
				return true;
			},
		} as unknown as WorktreeManager;

		const watcher = new GitHubWatcher({
			pearls: pearls as unknown as PearlsClient,
			conductor,
			worktrees: mockWorktrees,
			autonomy: {
				lightsOut: true,
				autoMerge: true,
				requireHumanApprovalOn: ["**/auth/**"],
			},
			fetchPrStatus: async () => ({
				state: "OPEN",
				checksPassing: true,
			}),
			getChangedFiles: (p) =>
				p.id === authPearl.id ? ["src/auth/jwt.ts"] : ["docs/guide.md"],
			mergePr: async (url) => {
				mergedUrls.push(url);
				return true;
			},
		});

		const results = await watcher.pollOnce();
		expect(results).toContainEqual({ pearlId: safePearl.id, action: "auto_merged" });
		expect(results).toContainEqual({ pearlId: authPearl.id, action: "updated" });
		expect(mergedUrls).toEqual(["https://github.com/org/repo/pull/101"]);
		expect(cleanedMols).toContain(safePearl.id);

		expect((await pearls.get(safePearl.id)).status).toBe("done");
		const updatedAuth = await pearls.get(authPearl.id);
		expect(updatedAuth.status).toBe("review");
		expect(
			(updatedAuth.context as { autonomy_evaluation?: { reason?: string } })?.autonomy_evaluation
				?.reason,
		).toContain("src/auth/jwt.ts");
	});

	test("POST /api/goals wires dependsOn links and GET /api/goals reports live progress", async () => {
		const createRes = await fetch(`${daemon.url}/api/goals`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				title: "Ship SSO before Acme demo",
				tickets: [
					{ key: "backend", formula: "worktree_epic", vars: { name: "sso-api" } },
					{ key: "frontend", formula: "worktree_epic", vars: { name: "sso-ui" }, dependsOn: ["backend"] },
				],
			}),
		});
		expect(createRes.status).toBe(201);
		const created = (await createRes.json()) as {
			goalId: string;
			ticketIds: Record<string, string>;
		};
		expect(created.goalId).toBeTruthy();
		expect(pearls.deps).toEqual([
			{ childId: created.ticketIds.frontend!, parentId: created.ticketIds.backend! },
		]);

		// Mark backend done and check progress
		await pearls.update(created.ticketIds.backend!, { status: "done" });

		const listRes = await fetch(`${daemon.url}/api/goals`);
		expect(listRes.status).toBe(200);
		const listBody = (await listRes.json()) as {
			goals: Array<{ goal: Pearl; stats: { total: number; done: number; percent: number } }>;
		};
		expect(listBody.goals.length).toBe(1);
		expect(listBody.goals[0]?.stats.total).toBe(2);
		expect(listBody.goals[0]?.stats.done).toBe(1);
		expect(listBody.goals[0]?.stats.percent).toBe(50);
	});
});
