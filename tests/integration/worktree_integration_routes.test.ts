import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "../../src/config/schema";
import type { Pearl, PearlStatus, PearlsClient } from "../../src/core/pearls";
import { WorkQueue } from "../../src/core/queue";
import { DaemonServer } from "../../src/daemon/server";
import { Conductor } from "../../src/services/conductor";
import type { WorkflowEngine } from "../../src/services/workflow-engine";
import { WorktreeManager } from "../../src/services/worktree-manager";

function createInMemoryPearls(): PearlsClient & { store: Map<string, Pearl> } {
	const store = new Map<string, Pearl>();
	let seq = 1;
	const now = () => new Date().toISOString();

	const mock = {
		store,
		async create(title: string, opts: any = {}) {
			const id = `prl-int-${seq++}`;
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
		async addDependency() {},
		async sync() {},
		async doctor() {
			return true;
		},
	};
	return mock as unknown as PearlsClient & { store: Map<string, Pearl> };
}

describe("Worktree Integration Routes & MCP", () => {
	let tempRoot: string;
	let repoDir: string;
	let server: DaemonServer;
	let queue: WorkQueue;
	let worktrees: WorktreeManager;
	let pearls: PearlsClient & { store: Map<string, Pearl> };
	let baseUrl: string;

	beforeEach(async () => {
		tempRoot = mkdtempSync(join(tmpdir(), "citadel-int-routes-"));
		repoDir = join(tempRoot, "repo");
		spawnSync("git", ["init", "-b", "main", repoDir]);
		spawnSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
		spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
		writeFileSync(join(repoDir, "README.md"), "# Repo\n");
		spawnSync("git", ["add", "."], { cwd: repoDir });
		spawnSync("git", ["commit", "-m", "init"], { cwd: repoDir });

		pearls = createInMemoryPearls();
		queue = new WorkQueue(join(tempRoot, "queue.sqlite"));
		worktrees = new WorktreeManager({
			repoRoot: repoDir,
			worktreesRoot: join(tempRoot, "worktrees"),
			dbPath: join(tempRoot, "worktrees.sqlite"),
			basePort: 4600,
		});

		const config = ConfigSchema.parse({
			providers: { ollama: { baseURL: "http://127.0.0.1:11434/v1", apiKey: "ollama" } },
			agents: {
				worker: { provider: "ollama", model: "llama3:8b", minWorkers: 0, maxWorkers: 1 },
				gatekeeper: { provider: "ollama", model: "llama3:8b", minWorkers: 0, maxWorkers: 1 },
			},
			pearls: { path: ".pearls", binary: "prl", autoSync: false },
			autonomy: {
				lightsOut: false,
				autoMerge: false,
				requireHumanApprovalOn: ["**/auth/**"],
			},
		});

		const conductor = new Conductor(pearls, queue, config);
		const mockEngine = {
			init: async () => {},
			instantiateFormula: async (f: string) => `mol-${f}`,
		} as unknown as WorkflowEngine;

		server = new DaemonServer({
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
		baseUrl = started.url;
	});

	afterEach(() => {
		server?.stop();
		worktrees.close();
		queue.close();
		rmSync(tempRoot, { recursive: true, force: true });
	});

	test("GET /status and POST /integrate land local worktree and complete pearl", async () => {
		const pearl = await pearls.create("Add helper");
		const wt = worktrees.provision(pearl.id, "add-helper");
		writeFileSync(join(wt.path, "helper.ts"), "export const ok = true;\n");
		spawnSync("git", ["add", "helper.ts"], { cwd: wt.path });
		spawnSync("git", ["commit", "-m", "feat: add helper"], { cwd: wt.path });

		const statusRes = await fetch(`${baseUrl}/api/worktrees/${pearl.id}/status`);
		expect(statusRes.status).toBe(200);
		const statusJson = (await statusRes.json()) as { status: { aheadCount: number; canFastForward: boolean } };
		expect(statusJson.status.aheadCount).toBe(1);
		expect(statusJson.status.canFastForward).toBe(true);

		const landRes = await fetch(`${baseUrl}/api/worktrees/${pearl.id}/integrate`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ mode: "local", strategy: "ff-only", pearlId: pearl.id }),
		});
		expect(landRes.status).toBe(200);
		const landJson = (await landRes.json()) as { ok: boolean; cleaned: boolean; headSha: string };
		expect(landJson.ok).toBe(true);
		expect(landJson.cleaned).toBe(true);
		expect(existsSync(wt.path)).toBe(false);
		expect(readFileSync(join(repoDir, "helper.ts"), "utf-8")).toBe("export const ok = true;\n");

		const updated = await pearls.get(pearl.id);
		expect(updated.status).toBe("done");
	});

	test("MCP submit_work with pr_url persists context.pr_url and transitions to review", async () => {
		const pearl = await pearls.create("Open PR");
		await pearls.update(pearl.id, { status: "in_progress" });

		const res = await fetch(`${baseUrl}/mcp?mode=worker`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: {
					name: "submit_work",
					arguments: {
						pearlId: pearl.id,
						summary: "Opened pull request",
						output: { pr_url: "https://github.com/org/repo/pull/42" },
					},
				},
			}),
		});
		expect(res.status).toBe(200);
		const updated = await pearls.get(pearl.id);
		expect(updated.status).toBe("review");
		expect(updated.context?.pr_url).toBe("https://github.com/org/repo/pull/42");
	});

	test("MCP integrate_worktree escalates protected-path changes to needs_human", async () => {
		const pearl = await pearls.create("Touch auth");
		const wt = worktrees.provision(pearl.id, "touch-auth");
		mkdirSync(join(wt.path, "src/auth"), { recursive: true });
		writeFileSync(join(wt.path, "src/auth/login.ts"), "export const login = () => true;\n");
		spawnSync("git", ["add", "src/auth/login.ts"], { cwd: wt.path });
		spawnSync("git", ["commit", "-m", "feat: auth change"], { cwd: wt.path });

		const res = await fetch(`${baseUrl}/mcp?mode=worker`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 2,
				method: "tools/call",
				params: {
					name: "integrate_worktree",
					arguments: { pearlId: pearl.id, mode: "local" },
				},
			}),
		});
		expect(res.status).toBe(200);
		const body = (await res.json()) as { result: { content: Array<{ text: string }> } };
		const parsed = JSON.parse(body.result.content[0]!.text) as { ok: boolean; escalated: boolean };
		expect(parsed.ok).toBe(false);
		expect(parsed.escalated).toBe(true);

		const updated = await pearls.get(pearl.id);
		expect(updated.status).toBe("needs_human");
		expect(updated.context?.pending_decision).toBeDefined();
	});
});
