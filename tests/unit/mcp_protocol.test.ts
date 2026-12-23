import { describe, expect, it } from "bun:test";
import { CitadelMcpHandler } from "../../src/daemon/mcp-server";

describe("Citadel MCP Protocol (2026-07-28 + 2025-11-25/06-18)", () => {
	function createHandler() {
		const mockPearls = {
			getAll: async () => [],
			list: async () => [],
			get: async () => ({ id: "prl-1", title: "t", status: "open" }),
		} as any;
		const mockConductor = {
			getAllTelemetry: () => ({}),
			getActivityStore: () => undefined,
			emitEvent: () => {},
		} as any;
		const mockWorkflow = {} as any;
		return new CitadelMcpHandler({
			conductor: mockConductor,
			pearls: mockPearls,
			workflowEngine: mockWorkflow,
		});
	}

	it("supports 2026-07-28 stateless server/discover and version negotiation", async () => {
		const mcp = createHandler();

		const disc = (await mcp.handle({
			jsonrpc: "2.0",
			id: 1,
			method: "server/discover",
		})) as any;
		expect(disc.result.protocolVersions).toContain("2026-07-28");
		expect(disc.result.protocolVersions).toContain("2025-11-25");
		expect(disc.result.protocolVersions).not.toContain("2025-03-26");
		expect(disc.result.capabilities.resources).toBeDefined();
		expect(disc.result.instructions).toContain("citadel://guide/operator");

		const init = (await mcp.handle({
			jsonrpc: "2.0",
			id: 2,
			method: "initialize",
			params: { protocolVersion: "2025-11-25" },
		})) as any;
		expect(init.result.protocolVersion).toBe("2025-11-25");
		expect(init.result.instructions).toContain("get_factory_status");
	});

	it("exposes tool annotations and returns structuredContent on tools/call", async () => {
		const mcp = createHandler();

		const list = (await mcp.handle({
			jsonrpc: "2.0",
			id: 3,
			method: "tools/list",
		})) as any;
		const listTickets = list.result.tools.find((t: any) => t.name === "list_tickets");
		const createTicket = list.result.tools.find((t: any) => t.name === "create_ticket");
		const listWorkspaces = list.result.tools.find((t: any) => t.name === "list_workspaces");
		const operatorNames = list.result.tools.map((t: any) => t.name);
		expect(listTickets.annotations.readOnlyHint).toBe(true);
		expect(listTickets.inputSchema.properties.workspace).toBeDefined();
		expect(createTicket.inputSchema.properties.title).toBeDefined();
		expect(createTicket.inputSchema.properties.workspace).toBeDefined();
		expect(listWorkspaces.outputSchema).toBeDefined();
		expect(operatorNames).toContain("control_ticket");
		expect(operatorNames).not.toContain("approve_ticket");
		expect(operatorNames).not.toContain("submit_work");

		const call = (await mcp.handle({
			jsonrpc: "2.0",
			id: 4,
			method: "tools/call",
			params: { name: "list_runners", arguments: {} },
		})) as any;
		expect(call.result.structuredContent).toEqual({ online: 0, runners: [] });
		expect(JSON.parse(call.result.content[0].text)).toEqual({ online: 0, runners: [] });
	});

	it("exposes citadel://guide/operator and citadel://factory/status resources", async () => {
		const mcp = createHandler();

		const resList = (await mcp.handle({
			jsonrpc: "2.0",
			id: 5,
			method: "resources/list",
		})) as any;
		expect(resList.result.resources.map((r: any) => r.uri)).toEqual([
			"citadel://guide/operator",
			"citadel://factory/status",
		]);

		const guide = (await mcp.handle({
			jsonrpc: "2.0",
			id: 6,
			method: "resources/read",
			params: { uri: "citadel://guide/operator" },
		})) as any;
		expect(guide.result.contents[0].mimeType).toBe("text/markdown");
		expect(guide.result.contents[0].text).toContain("Citadel Multi-Workspace Operator Guide");

		const status = (await mcp.handle({
			jsonrpc: "2.0",
			id: 7,
			method: "resources/read",
			params: { uri: "citadel://factory/status" },
		})) as any;
		expect(status.result.contents[0].mimeType).toBe("application/json");
		expect(JSON.parse(status.result.contents[0].text)).toHaveProperty("workspaces");
	});

	it("enforces role scoping for worker and gatekeeper modes", async () => {
		const mcp = createHandler();

		const workerList = (await mcp.handle(
			{ jsonrpc: "2.0", id: 8, method: "tools/list" },
			null,
			"worker",
		)) as any;
		const workerNames = workerList.result.tools.map((t: any) => t.name);
		expect(workerNames).toContain("submit_work");
		expect(workerNames).not.toContain("resolve_decision");
		expect(workerNames).not.toContain("approve_work");
		expect(workerNames).not.toContain("control_workspace");

		const forbidden = (await mcp.handle(
			{
				jsonrpc: "2.0",
				id: 9,
				method: "tools/call",
				params: { name: "resolve_decision", arguments: { pearlId: "prl-1", optionId: "yes" } },
			},
			null,
			"worker",
		)) as any;
		expect(forbidden.error.code).toBe(-32003);

		const gkList = (await mcp.handle(
			{ jsonrpc: "2.0", id: 10, method: "tools/list" },
			null,
			"gatekeeper",
		)) as any;
		const gkNames = gkList.result.tools.map((t: any) => t.name);
		expect(gkNames).toContain("approve_work");
		expect(gkNames).toContain("reject_work");
		expect(gkNames).not.toContain("resolve_decision");
		expect(gkNames).not.toContain("control_workspace");
	});
});
