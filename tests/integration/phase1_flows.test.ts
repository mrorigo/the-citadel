import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "../../src/config/schema";
import type { Pearl, PearlsClient } from "../../src/core/pearls";
import { WorkQueue } from "../../src/core/queue";
import { DaemonServer } from "../../src/daemon/server";
import { Conductor } from "../../src/services/conductor";
import { GitHubWatcher } from "../../src/services/github-watcher";
import type { WorkflowEngine } from "../../src/services/workflow-engine";
import type { WorktreeManager } from "../../src/services/worktree-manager";

class InMemoryPearls {
	public store = new Map<string, Pearl>();
	public comments: Array<{ id: string; text: string }> = [];

	constructor() {
		const now = new Date().toISOString();
		this.store.set("prl-10", {
			id: "prl-10",
			title: "Export workspace data",
			status: "in_progress",
			priority: 1,
			labels: [],
			created_at: now,
			updated_at: now,
		});
		this.store.set("prl-20", {
			id: "prl-20",
			title: "Open PR awaiting merge",
			status: "review",
			priority: 1,
			labels: ["review"],
			parent: "mol-20",
			context: { pr_url: "https://github.com/org/repo/pull/42" },
			created_at: now,
			updated_at: now,
		});
	}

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
	async update(id: string, changes: Partial<Pearl> & { remove_labels?: string[] }) {
		const cur = await this.get(id);
		let labels = changes.labels ? [...(cur.labels || []), ...changes.labels] : [...(cur.labels || [])];
		if (changes.remove_labels) {
			labels = labels.filter((l) => !changes.remove_labels?.includes(l));
		}
		const updated: Pearl = { ...cur, ...changes, labels, updated_at: new Date().toISOString() };
		this.store.set(id, updated);
		return updated;
	}
	async addComment(id: string, text: string) {
		this.comments.push({ id, text });
		return "ok";
	}
	async listComments(id: string) {
		return this.comments
			.filter((c) => c.id === id)
			.map((c) => ({ author: "system", content: c.text, created_at: new Date().toISOString() }));
	}
}

describe("Phase 1 Flows: MCP ask_decision + GitHubWatcher", () => {
	let tempDir: string;
	let queue: WorkQueue;
	let pearls: InMemoryPearls;
	let conductor: Conductor;
	let daemon: DaemonServer;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "citadel-p1-test-"));
		queue = new WorkQueue(join(tempDir, "queue.sqlite"));
		pearls = new InMemoryPearls();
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
			instantiateFormula: async (f: string) => `mol-${f}`,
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

	test("POST /mcp exposes tools and ask_decision transitions pearl to needs_human", async () => {
		const listRes = await fetch(`${daemon.url}/mcp`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
		});
		expect(listRes.status).toBe(200);
		const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
		const toolNames = listJson.result.tools.map((t) => t.name);
		expect(toolNames).toContain("ask_decision");
		expect(toolNames).toContain("list_formulas");
		expect(toolNames).toContain("instantiate_formula");
		expect(toolNames).toContain("delegate_task");
		expect(toolNames).toContain("report_progress");

		const callRes = await fetch(`${daemon.url}/mcp`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 2,
				method: "tools/call",
				params: {
					name: "ask_decision",
					arguments: {
						pearlId: "prl-10",
						question: "Which export format for v1?",
						options: [
							{ id: "csv", label: "CSV zip", recommended: true },
							{ id: "json", label: "JSON only", recommended: false },
						],
					},
				},
			}),
		});
		expect(callRes.status).toBe(200);

		const updated = await pearls.get("prl-10");
		expect(updated.status).toBe("needs_human");
		expect((updated.context as { pending_decision?: { question?: string } })?.pending_decision?.question).toBe(
			"Which export format for v1?",
		);
	});

	test("GitHubWatcher transitions merged PR from review to done and cleans worktree", async () => {
		let cleanedMolecule = "";
		const mockWorktrees = {
			cleanup: (molId: string) => {
				cleanedMolecule = molId;
				return true;
			},
		} as unknown as WorktreeManager;

		const watcher = new GitHubWatcher({
			pearls: pearls as unknown as PearlsClient,
			conductor,
			worktrees: mockWorktrees,
			fetchPrStatus: async () => ({
				state: "MERGED",
				reviewDecision: "APPROVED",
				checksPassing: true,
			}),
		});

		const results = await watcher.pollOnce();
		expect(results).toEqual([{ pearlId: "prl-20", action: "merged" }]);
		expect((await pearls.get("prl-20")).status).toBe("done");
		expect(cleanedMolecule).toBe("mol-20");
	});
});
