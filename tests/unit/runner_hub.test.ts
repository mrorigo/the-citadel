import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pearl } from "../../src/core/pearls";
import { RunnerHub, type RunnerHubEvent, type RunnerSocket } from "../../src/daemon/runner-hub";

class MockRunnerSocket implements RunnerSocket {
	public sent: Array<Record<string, unknown>> = [];
	public closed = false;
	public closeCode?: number;

	send(data: string): void {
		this.sent.push(JSON.parse(data) as Record<string, unknown>);
	}

	close(code?: number): void {
		this.closed = true;
		this.closeCode = code;
	}
}

const dummyPearl: Pearl = {
	id: "prl-test01",
	title: "Test task",
	description: "Run on remote runner",
	status: "in_progress",
	priority: 1,
	labels: [],
	created_at: new Date().toISOString(),
	updated_at: new Date().toISOString(),
};

describe("RunnerHub", () => {
	let tempDir: string;
	let events: RunnerHubEvent[];
	let hub: RunnerHub;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "citadel-runner-hub-"));
		events = [];
		hub = new RunnerHub({
			tokenStorePath: join(tempDir, "runners.json"),
			heartbeatTimeoutMs: 1000,
			onEvent: (ev) => events.push(ev),
		});
	});

	afterEach(() => {
		hub.stop();
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("creates, verifies, sanitizes, and revokes runner tokens", () => {
		const created = hub.createToken("mac-mini");
		expect(created.id).toMatch(/^rnr_/);
		expect(created.token).toMatch(/^ctd_rnr_/);

		const verified = hub.verifyToken(created.token);
		expect(verified).not.toBeNull();
		expect(verified?.id).toBe(created.id);
		expect(hub.verifyToken("invalid-token")).toBeNull();

		const listed = hub.listTokens();
		expect(listed).toHaveLength(1);
		expect(listed[0].id).toBe(created.id);
		expect(JSON.stringify(listed)).not.toContain(created.token);

		expect(hub.revokeRunner(created.id)).toBe(true);
		expect(hub.verifyToken(created.token)).toBeNull();
		expect(hub.listTokens()).toHaveLength(0);
	});

	it("registers runners on hello and selects by tags, runnerId, and available capacity", () => {
		const t1 = hub.createToken("mac-mini");
		const t2 = hub.createToken("linux-gpu");
		const ws1 = new MockRunnerSocket();
		const ws2 = new MockRunnerSocket();

		hub.handleSocketOpen(ws1, hub.verifyToken(t1.token)!);
		hub.handleSocketMessage(
			ws1,
			JSON.stringify({
				type: "runner:hello",
				runnerId: "runner-mac",
				name: "Mac Mini",
				hostname: "mac-mini.local",
				os: "darwin",
				arch: "arm64",
				tags: ["macos", "ollama"],
				maxConcurrency: 2,
				acpAgents: ["codex", "opencode"],
				ollamaModels: ["qwen2.5-coder:32b"],
			}),
		);

		hub.handleSocketOpen(ws2, hub.verifyToken(t2.token)!);
		hub.handleSocketMessage(
			ws2,
			JSON.stringify({
				type: "runner:hello",
				runnerId: "runner-gpu",
				name: "Linux GPU",
				hostname: "gpu-box",
				os: "linux",
				arch: "x64",
				tags: ["linux", "gpu"],
				maxConcurrency: 4,
				acpAgents: ["claude-code"],
				ollamaModels: [],
			}),
		);

		expect(ws1.sent[0]).toEqual({ type: "runner:welcome", runnerId: "runner-mac", accepted: true });
		expect(hub.listRunners()).toHaveLength(2);
		expect(events.filter((e) => e.type === "runner:connected")).toHaveLength(2);

		// Tag filtering
		expect(hub.selectRunner({ tags: ["GPU", "linux"] })?.runnerId).toBe("runner-gpu");
		expect(hub.selectRunner({ tags: ["macos"] })?.runnerId).toBe("runner-mac");
		expect(hub.selectRunner({ tags: ["windows"] })).toBeNull();

		// Explicit runnerId pin
		expect(hub.selectRunner({ runnerId: "runner-mac" })?.runnerId).toBe("runner-mac");
		expect(hub.selectRunner({ runnerId: "missing" })).toBeNull();

		// Concurrency saturation
		hub.handleSocketMessage(ws1, JSON.stringify({ type: "runner:heartbeat", activeJobs: 2 }));
		expect(hub.selectRunner({ runnerId: "runner-mac" })).toBeNull();
	});

	it("dispatches jobs, relays updates and permissions, and resolves results", async () => {
		const t1 = hub.createToken("worker-box");
		const ws = new MockRunnerSocket();
		hub.handleSocketOpen(ws, hub.verifyToken(t1.token)!);
		hub.handleSocketMessage(
			ws,
			JSON.stringify({
				type: "runner:hello",
				runnerId: "r1",
				name: "Worker Box",
				os: "linux",
				arch: "x64",
				tags: ["linux"],
				maxConcurrency: 2,
			}),
		);

		const updates: string[] = [];
		const jobPromise = hub.dispatchJob(
			"r1",
			{
				jobId: "job-1",
				pearl: dummyPearl,
				role: "worker",
				prompt: "Fix bug",
				baseSha: "abc123",
				bundleUrl: "http://127.0.0.1:4141/api/runners/jobs/job-1/bundle",
				uploadUrl: "http://127.0.0.1:4141/api/runners/jobs/job-1/bundle",
				mcpUrl: "http://127.0.0.1:4141/mcp",
			},
			{
				onUpdate: (u) => {
					if (u.content) updates.push(u.content);
				},
				onPermissionRequest: async () => ({ decision: "allow", optionId: "allow-once" }),
			},
		);

		expect(hub.getRunner("r1")?.activeJobs).toBe(1);
		expect(ws.sent.some((m) => m.type === "job:start" && m.jobId === "job-1")).toBe(true);

		// Stream an update
		hub.handleSocketMessage(
			ws,
			JSON.stringify({
				type: "job:update",
				jobId: "job-1",
				update: { kind: "text", content: "Working..." },
			}),
		);
		expect(updates).toEqual(["Working..."]);

		// Permission round-trip
		hub.handleSocketMessage(
			ws,
			JSON.stringify({
				type: "job:permission_request",
				jobId: "job-1",
				requestId: "perm-1",
				request: { sessionId: "s1", toolName: "shell", options: [] },
			}),
		);
		await new Promise((r) => setTimeout(r, 10));
		expect(
			ws.sent.some(
				(m) =>
					m.type === "job:permission_response" &&
					m.requestId === "perm-1" &&
					(m.decision as { decision?: string })?.decision === "allow",
			),
		).toBe(true);

		// Complete job
		hub.handleSocketMessage(
			ws,
			JSON.stringify({
				type: "job:result",
				jobId: "job-1",
				status: "completed",
				hasBundle: true,
				headSha: "def456",
				output: "All done",
			}),
		);

		const result = await jobPromise;
		expect(result.status).toBe("completed");
		expect(result.hasBundle).toBe(true);
		expect(result.headSha).toBe("def456");
		expect(hub.getRunner("r1")?.activeJobs).toBe(0);
	});

	it("prunes stale runners and fails their in-flight jobs", async () => {
		const t1 = hub.createToken("stale-box");
		const ws = new MockRunnerSocket();
		hub.handleSocketOpen(ws, hub.verifyToken(t1.token)!);
		hub.handleSocketMessage(
			ws,
			JSON.stringify({ type: "runner:hello", runnerId: "stale-1", maxConcurrency: 1 }),
		);

		const jobPromise = hub.dispatchJob("stale-1", {
			jobId: "job-stale",
			pearl: dummyPearl,
			role: "worker",
			prompt: "Run",
			baseSha: "abc",
			bundleUrl: "http://x/b",
			uploadUrl: "http://x/b",
			mcpUrl: "http://x/mcp",
		});

		const pruned = hub.pruneStaleRunners(Date.now() + 5000);
		expect(pruned).toEqual(["stale-1"]);
		expect(ws.closed).toBe(true);
		expect(hub.listRunners()).toHaveLength(0);
		await expect(jobPromise).rejects.toThrow(/disconnected/);
	});
});
