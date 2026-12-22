import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "../../src/config/schema";
import type { Pearl, PearlsClient } from "../../src/core/pearls";
import { WorkQueue } from "../../src/core/queue";
import { DaemonServer } from "../../src/daemon/server";
import { ACPRuntime, DockerSandboxRuntime, RuntimeRegistry } from "../../src/runtimes";
import { Conductor } from "../../src/services/conductor";
import type { WorkflowEngine } from "../../src/services/workflow-engine";
import { MockPearlsClient } from "../helpers/mock_pearls";

describe("M4: Per-Ticket Runtime Overrides & Follow-Up Resume", () => {
	let tempDir: string;
	let queue: WorkQueue;
	let pearls: MockPearlsClient;
	let conductor: Conductor;
	let daemon: DaemonServer;

	const baseConfig = ConfigSchema.parse({
		providers: { ollama: { baseURL: "http://localhost:11434/v1", apiKey: "ollama" } },
		agents: {
			worker: { provider: "ollama", model: "default-model", runtime: "ai-sdk", minWorkers: 0, maxWorkers: 1 },
			gatekeeper: { provider: "ollama", model: "default-model", minWorkers: 0, maxWorkers: 1 },
		},
		pearls: { path: ".pearls", binary: "prl", autoSync: false },
	});

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "citadel-m4-test-"));
		queue = new WorkQueue(join(tempDir, "queue.sqlite"));
		const now = new Date().toISOString();
		pearls = new MockPearlsClient([
			{
				id: "prl-review-1",
				title: "Implement pagination",
				status: "review",
				priority: 1,
				labels: ["review"],
				context: {},
				created_at: now,
				updated_at: now,
			},
		]);
		conductor = new Conductor(pearls as unknown as PearlsClient, queue, baseConfig);
		const mockEngine = {
			init: async () => {},
			instantiateFormula: async (formula: string) => {
				const now = new Date().toISOString();
				const id = `mol-${formula}`;
				pearls.store.set(id, {
					id,
					title: formula,
					status: "open",
					priority: 1,
					created_at: now,
					updated_at: now,
				});
				return id;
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

	test("RuntimeRegistry honors per-ticket runtime and sandbox overrides", () => {
		const registry = new RuntimeRegistry();
		const acpRuntime = registry.resolve("worker", baseConfig, pearls as unknown as PearlsClient, {
			runtime: "acp",
			acpPreset: "gemini",
		});
		expect(acpRuntime).toBeInstanceOf(ACPRuntime);

		const sandboxRuntime = registry.resolve(
			"worker",
			baseConfig,
			pearls as unknown as PearlsClient,
			{ runtime: "docker-sandbox", acpPreset: "claude-code" },
		);
		expect(sandboxRuntime).toBeInstanceOf(DockerSandboxRuntime);
	});

	test("POST /api/molecules attaches runtime_override and POST /api/pearls/:id/followup resumes pearl", async () => {
		const molRes = await fetch(`${daemon.url}/api/molecules`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				formula: "worktree_epic",
				runtime: "acp",
				acpPreset: "codex",
				model: "o3",
			}),
		});
		expect(molRes.status).toBe(201);
		const mol = await pearls.get("mol-worktree_epic");
		expect(mol.context?.runtime_override).toEqual({
			runtime: "acp",
			acpPreset: "codex",
			model: "o3",
		});

		const followRes = await fetch(`${daemon.url}/api/pearls/prl-review-1/followup`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ message: "Please also add cursor-based pagination tests." }),
		});
		expect(followRes.status).toBe(200);

		const resumed = await pearls.get("prl-review-1");
		expect(resumed.status).toBe("open");
		expect(resumed.context?.follow_up_message).toBe(
			"Please also add cursor-based pagination tests.",
		);
		expect(pearls.comments.some((c) => c.text.includes("cursor-based pagination"))).toBe(true);
	});
});
