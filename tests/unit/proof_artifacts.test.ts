import { describe, expect, it } from "bun:test";
import { FormulaStepSchema } from "../../src/core/formula";
import type { Pearl, PearlsClient } from "../../src/core/pearls";
import { CitadelMcpHandler } from "../../src/daemon/mcp-server";
import type { Conductor } from "../../src/services/conductor";
import type { WorkflowEngine } from "../../src/services/workflow-engine";

describe("Proof & Acceptance Artifacts (P0.4)", () => {
	it("parses proofs on FormulaStepSchema", () => {
		const parsed = FormulaStepSchema.parse({
			id: "verify",
			title: "Verify",
			description: "Run checks",
			proofs: [
				{ kind: "command", label: "Unit tests", command: "bun test", required: true },
				{ kind: "manual", label: "Visual QA" },
			],
		});
		expect(parsed.proofs).toHaveLength(2);
		expect(parsed.proofs?.[0]?.command).toBe("bun test");
		expect(parsed.proofs?.[1]?.required).toBe(true);
	});

	it("blocks approve_work until required proofs pass, then approves once recorded", async () => {
		let pearl: Pearl = {
			id: "prl-proof1",
			title: "Ship feature",
			status: "verify",
			priority: 1,
			labels: [],
			created_at: new Date().toISOString(),
			updated_at: new Date().toISOString(),
			context: {
				required_proofs: [{ kind: "command", label: "Unit tests", command: "bun test", required: true }],
			},
		};

		const mockPearls = {
			get: async () => pearl,
			update: async (_id: string, patch: Partial<Pearl>) => {
				pearl = { ...pearl, ...patch };
				return pearl;
			},
			addComment: async () => {},
		} as unknown as PearlsClient;

		const mockConductor = { emitEvent: () => {} } as unknown as Conductor;
		const mcp = new CitadelMcpHandler({
			pearls: mockPearls,
			conductor: mockConductor,
			workflowEngine: {} as WorkflowEngine,
		});

		// Attempt approval before proof is recorded → should return JSON-RPC error
		const blocked = await mcp.handle({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: "approve_work", arguments: { pearlId: "prl-proof1", note: "LGTM" } },
		});
		expect(blocked.error).toBeDefined();
		expect(String((blocked.error as { message?: string }).message)).toContain("Unit tests");

		// Record passing proof
		const recorded = await mcp.handle({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: {
				name: "record_proof",
				arguments: {
					pearlId: "prl-proof1",
					kind: "command",
					label: "Unit tests",
					status: "pass",
					command: "bun test",
					output: "42 pass, 0 fail",
				},
			},
		});
		expect(recorded.error).toBeUndefined();

		// Now approval succeeds
		const approved = await mcp.handle({
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: { name: "approve_work", arguments: { pearlId: "prl-proof1", note: "All green" } },
		});
		expect(approved.error).toBeUndefined();
		expect(pearl.status).toBe("done");
	});
});
