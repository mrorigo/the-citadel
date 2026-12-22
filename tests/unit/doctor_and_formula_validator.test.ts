import { describe, expect, it } from "bun:test";
import type { Formula } from "../../src/core/formula";
import { validateFormula } from "../../src/core/formula-validator";
import { detectBestStarterConfig } from "../../src/services/doctor";

describe("Formula Validator", () => {
	const baseFormula: Formula = {
		formula: "feature",
		description: "Test feature workflow",
		steps: [
			{ id: "plan", title: "Plan", description: "Plan work", agent: "architect" },
			{
				id: "implement",
				title: "Implement",
				description: "Write code",
				needs: ["plan"],
				agent: "worker",
				verifier: "security-gatekeeper",
			},
		],
	};

	it("passes a valid DAG with configured roles", () => {
		const res = validateFormula(
			baseFormula,
			new Set(["architect", "worker", "gatekeeper", "security-gatekeeper"]),
		);
		expect(res.valid).toBe(true);
		expect(res.issues).toHaveLength(0);
	});

	it("reports unknown needs targets and cycles as errors", () => {
		const broken: Formula = {
			formula: "broken",
			description: "Broken DAG",
			steps: [
				{ id: "a", title: "A", description: "A", needs: ["b", "missing"] },
				{ id: "b", title: "B", description: "B", needs: ["a"] },
			],
		};
		const res = validateFormula(broken);
		expect(res.valid).toBe(false);
		expect(res.issues.some((i) => i.message.includes("unknown step 'missing'"))).toBe(true);
		expect(res.issues.some((i) => i.message.includes("Dependency cycle"))).toBe(true);
	});

	it("warns on unconfigured agent or verifier roles without failing validation", () => {
		const res = validateFormula(baseFormula, new Set(["worker", "gatekeeper"]));
		expect(res.valid).toBe(true);
		expect(res.issues.filter((i) => i.severity === "warning")).toHaveLength(2);
	});
});

describe("Smart Init Starter Config", () => {
	it("returns a valid starter config with worker and gatekeeper roles", async () => {
		const starter = await detectBestStarterConfig();
		expect(starter.summary.length).toBeGreaterThan(0);
		const agents = starter.config.agents as Record<string, unknown>;
		expect(agents.worker).toBeDefined();
		expect(agents.gatekeeper).toBeDefined();
	});
});
