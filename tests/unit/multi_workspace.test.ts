import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectRegistry } from "../../src/core/projects";
import { CitadelMcpHandler } from "../../src/daemon/mcp-server";
import { RunnerHub } from "../../src/daemon/runner-hub";
import { WorkspaceManager } from "../../src/daemon/workspace-manager";

describe("Multi-Workspace Daemon & MCP Operator Suite", () => {
	const dirs: string[] = [];

	afterEach(() => {
		for (const d of dirs.splice(0)) {
			rmSync(d, { recursive: true, force: true });
		}
	});

	function makeWorkspace(name: string, maxFiles: number): string {
		const dir = mkdtempSync(join(tmpdir(), `citadel-ws-${name}-`));
		dirs.push(dir);
		mkdirSync(join(dir, ".citadel"), { recursive: true });
		writeFileSync(
			join(dir, ".citadel", "config.json"),
			JSON.stringify({
				providers: {},
				agents: { worker: { provider: "openai", model: "gpt-4o" } },
				pearls: {},
				autonomy: { maxFilesChanged: maxFiles },
			}),
		);
		return dir;
	}

	it("loads multiple workspaces concurrently with isolated config, queues, and activity stores", async () => {
		const regDir = mkdtempSync(join(tmpdir(), "citadel-reg-"));
		dirs.push(regDir);
		const registry = new ProjectRegistry(join(regDir, "projects.json"));
		const hub = new RunnerHub({ storePath: join(regDir, "runners.json") });

		const dirA = makeWorkspace("alpha", 10);
		const dirB = makeWorkspace("beta", 50);
		const projA = registry.register(dirA, "alpha");
		const projB = registry.register(dirB, "beta");

		const events: Array<{ projectId: string; type: string }> = [];
		const wm = new WorkspaceManager({
			projectRegistry: registry,
			runnerHub: hub,
			getDaemonUrl: () => "http://127.0.0.1:4141",
			onEvent: (projectId, ev) => events.push({ projectId, type: ev.type }),
		});

		const wsA = await wm.getOrLoad(projA.id);
		const wsB = await wm.getOrLoad(projB.id);

		expect(wsA.config.autonomy?.maxFilesChanged).toBe(10);
		expect(wsB.config.autonomy?.maxFilesChanged).toBe(50);

		wsA.activityStore.append({
			pearlId: "prl-a1",
			kind: "text",
			content: "Alpha workspace unique token",
		});
		wsB.activityStore.append({
			pearlId: "prl-b1",
			kind: "text",
			content: "Beta workspace unique token",
		});

		const mcp = new CitadelMcpHandler({
			conductor: wsA.conductor,
			pearls: wsA.pearls,
			workflowEngine: wsA.workflowEngine,
			workspaceManager: wm,
			runnerHub: hub,
			getActiveWorkspaceId: () => projA.id,
		});

		const listRes = (await mcp.handle({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: "list_workspaces", arguments: {} },
		})) as any;
		const listPayload = JSON.parse(listRes.result.content[0].text);
		expect(listPayload.workspaces).toHaveLength(2);
		expect(listPayload.activeWorkspaceId).toBe(projA.id);

		const searchB = (await mcp.handle({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: {
				name: "search_activity",
				arguments: { pearlId: "prl-b1", query: "Beta", workspace: "beta" },
			},
		})) as any;
		const searchPayload = JSON.parse(searchB.result.content[0].text);
		expect(searchPayload.count).toBe(1);
		expect(searchPayload.events[0].content).toContain("Beta workspace");

		const statusRes = (await mcp.handle({
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: { name: "get_factory_status", arguments: {} },
		})) as any;
		const statusPayload = JSON.parse(statusRes.result.content[0].text);
		expect(statusPayload.workspaces).toHaveLength(2);
		expect(statusPayload.runners.online).toBe(0);

		await wm.stopAll();
		hub.stop();
	});
});
