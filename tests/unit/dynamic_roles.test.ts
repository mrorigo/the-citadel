import { afterEach, describe, expect, it } from "bun:test";
import { EvaluatorAgent } from "../../src/agents/evaluator";
import { WorkerAgent } from "../../src/agents/worker";
import { CONFIG_KEY, resetConfig } from "../../src/config";
import { isGatekeeperRole } from "../../src/config/schema";
import { FormulaStepSchema } from "../../src/core/formula";
import { setGlobalSingleton } from "../../src/core/registry";

describe("Dynamic Agent Roles & Capabilities", () => {
	afterEach(() => {
		resetConfig();
	});

	it("classifies gatekeeper roles by explicit kind or default name", () => {
		expect(isGatekeeperRole("gatekeeper")).toBe(true);
		expect(isGatekeeperRole("worker")).toBe(false);
		expect(isGatekeeperRole("architect")).toBe(false);
		expect(isGatekeeperRole("security-gatekeeper", { kind: "gatekeeper" })).toBe(true);
		expect(isGatekeeperRole("gatekeeper", { kind: "worker" })).toBe(false);
	});

	it("omits write/edit/shell tools when readOnly is true on a worker role", () => {
		setGlobalSingleton(CONFIG_KEY, {
			pearls: { autoSync: false },
			providers: { openai: { apiKey: "test" } },
			agents: {
				architect: {
					provider: "openai",
					model: "gpt-4o",
					kind: "worker",
					readOnly: true,
				},
			},
		});

		const architect = new WorkerAgent("architect", {} as any);
		const tools = (architect as any).tools as Record<string, unknown>;

		expect(tools.read_file).toBeDefined();
		expect(tools.list_files).toBeDefined();
		expect(tools.grep_search).toBeDefined();
		expect(tools.submit_work).toBeDefined();
		expect(tools.write_file).toBeUndefined();
		expect(tools.edit_file).toBeUndefined();
		expect(tools.run_command).toBeUndefined();
	});

	it("allows EvaluatorAgent to instantiate with a custom verifier role", () => {
		setGlobalSingleton(CONFIG_KEY, {
			pearls: { autoSync: false },
			providers: { openai: { apiKey: "test" } },
			agents: {
				"security-gatekeeper": {
					provider: "openai",
					model: "gpt-4o",
					kind: "gatekeeper",
				},
			},
		});

		const verifier = new EvaluatorAgent({} as any, undefined, "security-gatekeeper");
		expect((verifier as any).role).toBe("security-gatekeeper");
		const tools = (verifier as any).tools as Record<string, unknown>;
		expect(tools.approve_work).toBeDefined();
		expect(tools.reject_work).toBeDefined();
	});

	it("accepts agent and verifier fields in FormulaStepSchema", () => {
		const step = FormulaStepSchema.parse({
			id: "audit",
			title: "Security audit",
			description: "Review auth changes",
			agent: "architect",
			verifier: "security-gatekeeper",
		});
		expect(step.agent).toBe("architect");
		expect(step.verifier).toBe("security-gatekeeper");
	});
});
