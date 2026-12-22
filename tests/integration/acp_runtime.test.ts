import { describe, expect, test } from "bun:test";
import { PROTOCOL_VERSION, agent } from "@agentclientprotocol/sdk";
import type { Pearl } from "../../src/core/pearls";
import { ACPRuntime, type RuntimeUpdateEvent } from "../../src/runtimes";
import { toAcpMcpServers } from "../../src/runtimes/acp";

const samplePearl: Pearl = {
	id: "prl-acp-1",
	title: "Add export endpoint",
	status: "in_progress",
	priority: 1,
	created_at: new Date().toISOString(),
	updated_at: new Date().toISOString(),
};

describe("ACPRuntime (in-process ACP AgentApp)", () => {
	test("runs initialize, session/new with cwd & mcpServers, streams updates, and handles permissions", async () => {
		let receivedCwd = "";
		let receivedMcpCount = 0;
		let permissionOutcome = "";

		const mockAgent = agent()
			.onRequest("initialize", () => ({
				protocolVersion: PROTOCOL_VERSION,
				agentCapabilities: { loadSession: true },
			}))
			.onRequest("session/new", ({ params }) => {
				receivedCwd = params.cwd;
				receivedMcpCount = params.mcpServers.length;
				return { sessionId: "acp-sess-1" };
			})
			.onRequest("session/prompt", async ({ params, client: clientCx }) => {
				await clientCx.notify("session/update", {
					sessionId: params.sessionId,
					update: {
						sessionUpdate: "tool_call",
						toolCallId: "tc-1",
						title: "edit src/export.ts",
						status: "in_progress",
					},
				});

				const perm = await clientCx.request("session/request_permission", {
					sessionId: params.sessionId,
					toolCall: {
						toolCallId: "tc-1",
						title: "edit src/export.ts",
						locations: [{ path: "src/export.ts" }],
					},
					options: [
						{ optionId: "allow", name: "Allow", kind: "allow_once" },
						{ optionId: "deny", name: "Deny", kind: "reject_once" },
					],
				});
				permissionOutcome =
					perm.outcome.outcome === "selected" ? perm.outcome.optionId : perm.outcome.outcome;

				await clientCx.notify("session/update", {
					sessionId: params.sessionId,
					update: {
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text: "Export implemented successfully." },
					},
				});

				return { stopReason: "end_turn" as const };
			});

		const updates: RuntimeUpdateEvent[] = [];
		const runtime = new ACPRuntime({ target: mockAgent });

		const res = await runtime.execute({
			pearl: samplePearl,
			role: "worker",
			prompt: "Implement CSV export",
			workspacePath: "/tmp/worktree-1",
			mcpServers: [{ name: "codesmart", command: "codesmart", args: ["serve-mcp"] }],
			onUpdate: (u) => updates.push(u),
			onPermissionRequest: async (req) => {
				expect(req.paths).toEqual(["src/export.ts"]);
				return { decision: "allow" };
			},
		});

		expect(res.status).toBe("completed");
		expect(res.sessionId).toBe("acp-sess-1");
		expect(res.output).toBe("Export implemented successfully.");
		expect(receivedCwd).toBe("/tmp/worktree-1");
		expect(receivedMcpCount).toBe(1);
		expect(permissionOutcome).toBe("allow");
		expect(updates.some((u) => u.kind === "tool_call" && u.toolName === "edit src/export.ts")).toBe(true);
		expect(updates.some((u) => u.kind === "text")).toBe(true);
	});

	test("resumes via session/load when loadSession is supported, and falls back when unsupported", async () => {
		let loadedSessionId = "";
		const resumableAgent = agent()
			.onRequest("initialize", () => ({
				protocolVersion: PROTOCOL_VERSION,
				agentCapabilities: { loadSession: true },
			}))
			.onRequest("session/load", ({ params }) => {
				loadedSessionId = params.sessionId;
				return {};
			})
			.onRequest("session/prompt", () => ({ stopReason: "end_turn" as const }));

		const runtime1 = new ACPRuntime({ target: resumableAgent });
		const res1 = await runtime1.execute({
			pearl: samplePearl,
			role: "worker",
			prompt: "Continue after human decision",
			workspacePath: "/tmp/worktree-1",
			resumeSessionId: "prev-sess-42",
		});
		expect(res1.status).toBe("completed");
		expect(res1.sessionId).toBe("prev-sess-42");
		expect(loadedSessionId).toBe("prev-sess-42");

		// Now test fallback when loadSession is false
		let fallbackPromptText = "";
		const nonResumableAgent = agent()
			.onRequest("initialize", () => ({
				protocolVersion: PROTOCOL_VERSION,
				agentCapabilities: { loadSession: false },
			}))
			.onRequest("session/new", () => ({ sessionId: "fresh-sess-99" }))
			.onRequest("session/prompt", ({ params }) => {
				const first = params.prompt[0];
				if (first && first.type === "text") fallbackPromptText = first.text;
				return { stopReason: "end_turn" as const };
			});

		const runtime2 = new ACPRuntime({ target: nonResumableAgent });
		const res2 = await runtime2.execute({
			pearl: samplePearl,
			role: "worker",
			prompt: "Continue after human decision",
			workspacePath: "/tmp/worktree-1",
			resumeSessionId: "prev-sess-42",
		});
		expect(res2.status).toBe("completed");
		expect(res2.sessionId).toBe("fresh-sess-99");
		expect(fallbackPromptText).toContain("RESUMED SESSION (Fresh Context Fallback)");
	});

	test("returns needs_human when permission handler escalates", async () => {
		const mockAgent = agent()
			.onRequest("initialize", () => ({
				protocolVersion: PROTOCOL_VERSION,
				agentCapabilities: {},
			}))
			.onRequest("session/new", () => ({ sessionId: "acp-sess-esc" }))
			.onRequest("session/prompt", async ({ params, client: clientCx }) => {
				await clientCx.request("session/request_permission", {
					sessionId: params.sessionId,
					toolCall: {
						toolCallId: "tc-auth",
						title: "edit src/auth/jwt.ts",
						locations: [{ path: "src/auth/jwt.ts" }],
					},
					options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
				});
				return { stopReason: "cancelled" as const };
			});

		const runtime = new ACPRuntime({ target: mockAgent });
		const res = await runtime.execute({
			pearl: samplePearl,
			role: "worker",
			prompt: "Update auth",
			workspacePath: "/tmp/worktree-1",
			onPermissionRequest: async () => ({ decision: "needs_human" }),
		});

		expect(res.status).toBe("needs_human");
	});

	test("converts HTTP MCP servers to citadel mcp-stdio bridge when agent lacks http MCP capability", () => {
		const bridged = toAcpMcpServers(
			[
				{
					name: "sisyphus",
					url: "http://127.0.0.1:4141/mcp",
					headers: { Authorization: "Bearer secret-tok" },
				},
			],
			false,
		);
		expect(bridged.length).toBe(1);
		const srv = bridged[0] as { name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> };
		expect(srv.name).toBe("sisyphus");
		expect(srv.command).toBe("bun");
		expect(srv.args).toContain("mcp-stdio");
		expect(srv.args).toContain("http://127.0.0.1:4141/mcp");
		expect(srv.env).toEqual([{ name: "CITADEL_MCP_TOKEN", value: "secret-tok" }]);
	});
});
