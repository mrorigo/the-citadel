import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "../../src/config/schema";
import type { Pearl, PearlsClient } from "../../src/core/pearls";
import { ProjectRegistry } from "../../src/core/projects";
import { WorkQueue } from "../../src/core/queue";
import { DaemonServer } from "../../src/daemon/server";
import { Conductor } from "../../src/services/conductor";
import type { WorkflowEngine } from "../../src/services/workflow-engine";
import { MockPearlsClient } from "../helpers/mock_pearls";

describe("DaemonServer HTTP + WebSocket API", () => {
	let tempDir: string;
	let queue: WorkQueue;
	let pearls: MockPearlsClient;
	let conductor: Conductor;
	let daemon: DaemonServer;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "citadel-daemon-test-"));
		queue = new WorkQueue(join(tempDir, "queue.sqlite"));
		const now = new Date().toISOString();
		pearls = new MockPearlsClient([
			{
				id: "prl-1",
				title: "Implement CSV export",
				status: "open",
				priority: 1,
				labels: ["hitl"],
				created_at: now,
				updated_at: now,
			},
		]);
		const config = ConfigSchema.parse({
			providers: { ollama: { baseURL: "http://localhost:11434/v1", apiKey: "ollama" } },
			agents: {
				worker: { provider: "ollama", model: "test", minWorkers: 0, maxWorkers: 1 },
				gatekeeper: { provider: "ollama", model: "test", minWorkers: 0, maxWorkers: 1 },
			},
			pearls: { path: ".pearls", binary: "prl", autoSync: false },
		});
		conductor = new Conductor(pearls as unknown as PearlsClient, queue, config);
		const mockWorkflowEngine = {
			init: async () => {},
			instantiateFormula: async (formula: string, vars: Record<string, string>) => {
				return `mol-${formula}-${vars.name || "default"}`;
			},
		} as unknown as WorkflowEngine;

		daemon = new DaemonServer({
			conductor,
			pearls: pearls as unknown as PearlsClient,
			queue,
			workflowEngine: mockWorkflowEngine,
			projectRegistry: new ProjectRegistry(join(tempDir, "projects.json")),
			activeProjectId: "test-project",
			host: "127.0.0.1",
			port: 0, // ephemeral port
			formulasDir: join(tempDir, "formulas"),
			brainRootDir: tempDir,
		});
		daemon.start();
	});

	afterEach(() => {
		daemon.stop();
		queue.close();
		rmSync(tempDir, { recursive: true, force: true });
	});

	test("GET /api/health returns ok, conductor status, and preflight checks", async () => {
		const res = await fetch(`${daemon.url}/api/health`);
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			status: string;
			conductor: { running: boolean };
			checks: { git: boolean; acpAgents: string[]; initialized: boolean };
		};
		expect(body.status).toBe("ok");
		expect(body.conductor.running).toBe(false);
		expect(typeof body.checks.git).toBe("boolean");
		expect(Array.isArray(body.checks.acpAgents)).toBe(true);
	});

	test("POST /api/pearls creates a quick task without requiring a formula", async () => {
		const res = await fetch(`${daemon.url}/api/pearls`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				title: "Fix pagination bug",
				description: "Cursor resets on page 2",
				runtime: "acp",
				acpPreset: "claude-code",
			}),
		});
		expect(res.status).toBe(201);
		const body = (await res.json()) as { pearl: Pearl };
		expect(body.pearl.title).toBe("Fix pagination bug");
		expect(body.pearl.context?.runtime_override).toEqual({
			runtime: "acp",
			acpPreset: "claude-code",
			model: undefined,
		});
	});

	test("GET /api/pearls and GET /api/pearls/:id return pearl state", async () => {
		const listRes = await fetch(`${daemon.url}/api/pearls`);
		expect(listRes.status).toBe(200);
		const listBody = (await listRes.json()) as { pearls: Pearl[] };
		expect(listBody.pearls.length).toBe(1);
		expect(listBody.pearls[0]?.id).toBe("prl-1");

		const detailRes = await fetch(`${daemon.url}/api/pearls/prl-1`);
		expect(detailRes.status).toBe(200);
		const detailBody = (await detailRes.json()) as { pearl: Pearl };
		expect(detailBody.pearl.title).toBe("Implement CSV export");
	});

	test("POST /api/molecules instantiates formula and broadcasts WS event", async () => {
		const received: Array<{ type: string; pearlId?: string }> = [];
		const wsUrl = daemon.url.replace("http://", "ws://") + "/ws";
		const ws = new WebSocket(wsUrl);

		await new Promise<void>((resolve, reject) => {
			ws.onopen = () => resolve();
			ws.onerror = (e) => reject(e);
		});

		ws.onmessage = (event) => {
			received.push(JSON.parse(String(event.data)));
		};

		// Wait briefly for initial conductor:status frame
		await new Promise((r) => setTimeout(r, 50));

		const res = await fetch(`${daemon.url}/api/molecules`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ formula: "worktree_epic", vars: { name: "auth" } }),
		});
		expect(res.status).toBe(201);
		const body = (await res.json()) as { moleculeId: string };
		expect(body.moleculeId).toBe("mol-worktree_epic-auth");

		await new Promise((r) => setTimeout(r, 50));
		ws.close();

		expect(received.some((e) => e.type === "conductor:status")).toBe(true);
		expect(received.some((e) => e.type === "pearl:updated" && e.pearlId === "mol-worktree_epic-auth")).toBe(true);
	});

	test("POST /api/pearls/:id/decision resolves decision and clears hitl label", async () => {
		const res = await fetch(`${daemon.url}/api/pearls/prl-1/decision`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ optionId: "csv_zip", resolvedBy: "origo", recordAdr: true }),
		});
		expect(res.status).toBe(200);
		const body = (await res.json()) as { pearl: Pearl };
		expect(body.pearl.labels).not.toContain("hitl");
		expect((body.pearl.context as { last_decision?: { option_id?: string } })?.last_decision?.option_id).toBe(
			"csv_zip",
		);
	});

	test("PUT /api/formulas/:name writes formula and blocks path traversal", async () => {
		const badRes = await fetch(`${daemon.url}/api/formulas/..%2Fevil`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ content: "formula = 'evil'" }),
		});
		expect(badRes.status).toBe(400);

		const putRes = await fetch(`${daemon.url}/api/formulas/my_flow`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ content: 'formula = "my_flow"\ndescription = "test"\n' }),
		});
		expect(putRes.status).toBe(200);

		const getRes = await fetch(`${daemon.url}/api/formulas`);
		const getBody = (await getRes.json()) as { formulas: Array<{ name: string; content: string }> };
		expect(getBody.formulas.length).toBe(1);
		expect(getBody.formulas[0]?.name).toBe("my_flow");
	});

	test("GET/PUT /api/brain, GET /api/pearls/:id/diff, and conductor.setSelfMcpUrl work end-to-end", async () => {
		conductor.setSelfMcpUrl(`${daemon.url}/mcp`, "tok-1");
		expect(conductor.getSelfMcpServer()?.url).toBe(`${daemon.url}/mcp`);
		expect(conductor.getSelfMcpServer()?.headers?.Authorization).toBe("Bearer tok-1");

		const putBrain = await fetch(`${daemon.url}/api/brain/concepts/arch`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ content: "---\ntitle: Architecture\n---\n\n# Architecture\nClean.\n" }),
		});
		expect(putBrain.status).toBe(200);

		const getBrain = await fetch(`${daemon.url}/api/brain`);
		expect(getBrain.status).toBe(200);
		const brainBody = (await getBrain.json()) as { entries: Array<{ slug: string; title: string }> };
		expect(brainBody.entries.some((e) => e.slug === "arch" && e.title === "Architecture")).toBe(
			true,
		);

		const diffRes = await fetch(`${daemon.url}/api/pearls/prl-1/diff`);
		expect(diffRes.status).toBe(200);
		const diffBody = (await diffRes.json()) as { pearlId: string; files: string[]; diff: string };
		expect(diffBody.pearlId).toBe("prl-1");
		expect(Array.isArray(diffBody.files)).toBe(true);
	});

	test("Bearer token auth rejects unauthenticated requests when token is configured", async () => {
		const authedDaemon = new DaemonServer({
			conductor,
			pearls: pearls as unknown as PearlsClient,
			queue,
			host: "127.0.0.1",
			port: 0,
			token: "secret-123",
		});
		authedDaemon.start();
		try {
			const unauth = await fetch(`${authedDaemon.url}/api/health`);
			expect(unauth.status).toBe(401);

			const auth = await fetch(`${authedDaemon.url}/api/health`, {
				headers: { authorization: "Bearer secret-123" },
			});
			expect(auth.status).toBe(200);
		} finally {
			authedDaemon.stop();
		}
	});
});
