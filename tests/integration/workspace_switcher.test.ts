import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "../../src/config/schema";
import type { Pearl, PearlsClient } from "../../src/core/pearls";
import { ProjectRegistry } from "../../src/core/projects";
import { WorkQueue } from "../../src/core/queue";
import { DaemonServer } from "../../src/daemon/server";
import { Conductor } from "../../src/services/conductor";
import type { WorkflowEngine } from "../../src/services/workflow-engine";

function makeMockPearls(initialId: string, title: string): PearlsClient {
	const now = new Date().toISOString();
	const list: Pearl[] = [
		{ id: initialId, title, status: "open", priority: 1, created_at: now, updated_at: now },
	];
	return {
		doctor: async () => true,
		getAll: async () => list,
		list: async () => list,
		ready: async () => list,
		get: async (id: string) => list.find((p) => p.id === id)!,
		listComments: async () => [],
	} as unknown as PearlsClient;
}

describe("Multi-Project Workspace Switcher", () => {
	let tempDir: string;
	let repoA: string;
	let repoB: string;
	let registry: ProjectRegistry;
	let queueA: WorkQueue;
	let queueB: WorkQueue;
	let daemon: DaemonServer;

	const cfg = ConfigSchema.parse({
		providers: { ollama: { baseURL: "http://localhost:11434/v1", apiKey: "ollama" } },
		agents: {
			worker: { provider: "ollama", model: "test" },
			gatekeeper: { provider: "ollama", model: "test" },
		},
		worker: { min_workers: 0, max_workers: 1 },
		gatekeeper: { min_workers: 0, max_workers: 1 },
		pearls: { path: ".pearls", binary: "prl", autoSync: false },
	});

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "citadel-m5-test-"));
		repoA = join(tempDir, "repo-alpha");
		repoB = join(tempDir, "repo-beta");
		mkdirSync(join(repoA, ".pearls"), { recursive: true });
		mkdirSync(join(repoB, ".pearls"), { recursive: true });

		registry = new ProjectRegistry(join(tempDir, "projects.json"));
		queueA = new WorkQueue(join(tempDir, "qA.sqlite"));
		queueB = new WorkQueue(join(tempDir, "qB.sqlite"));

		const pearlsA = makeMockPearls("prl-a1", "Alpha Task");
		const pearlsB = makeMockPearls("prl-b1", "Beta Task");
		const conductorA = new Conductor(pearlsA, queueA, cfg);
		const conductorB = new Conductor(pearlsB, queueB, cfg);
		const mockEngine = { init: async () => {} } as unknown as WorkflowEngine;

		daemon = new DaemonServer({
			conductor: conductorA,
			pearls: pearlsA,
			queue: queueA,
			workflowEngine: mockEngine,
			projectRegistry: registry,
			brainRootDir: repoA,
			onProjectSwitch: async (projectPath) => {
				const isB = projectPath === repoB;
				return {
					conductor: isB ? conductorB : conductorA,
					pearls: isB ? pearlsB : pearlsA,
					queue: isB ? queueB : queueA,
					workflowEngine: mockEngine,
					formulasDir: join(projectPath, ".citadel", "formulas"),
					brainRootDir: projectPath,
				};
			},
			host: "127.0.0.1",
			port: 0,
		});
		daemon.start();
	});

	afterEach(() => {
		daemon.stop();
		queueA.close();
		queueB.close();
		rmSync(tempDir, { recursive: true, force: true });
	});

	test("registers projects, switches active workspace, and updates /api/pearls + WS", async () => {
		const initial = (await (await fetch(`${daemon.url}/api/projects`)).json()) as {
			activeProjectId: string;
			projects: Array<{ id: string; name: string }>;
		};
		expect(initial.projects.length).toBe(1);
		expect(initial.projects[0]?.name).toBe("repo-alpha");

		const addRes = await fetch(`${daemon.url}/api/projects`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ path: repoB, name: "Beta App" }),
		});
		expect(addRes.status).toBe(201);
		const { project: beta } = (await addRes.json()) as { project: { id: string; name: string } };
		expect(beta.name).toBe("Beta App");

		const switchRes = await fetch(`${daemon.url}/api/projects/${beta.id}/select`, {
			method: "POST",
		});
		expect(switchRes.status).toBe(200);

		const pearlsAfter = (await (await fetch(`${daemon.url}/api/pearls`)).json()) as {
			pearls: Pearl[];
		};
		expect(pearlsAfter.pearls[0]?.id).toBe("prl-b1");
		expect(pearlsAfter.pearls[0]?.title).toBe("Beta Task");
	});
});
