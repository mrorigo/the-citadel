import { describe, expect, it } from "bun:test";
import { FormulaSchema } from "../../src/core/formula";
import { validateFormula } from "../../src/core/formula-validator";
import {
	formatTriageGuidanceSection,
	resolveTriagePolicy,
	shouldRouteToTriage,
} from "../../src/core/triage";

describe("Bounded Architect Triage (O2)", () => {
	it("routes a worker ticket to architect triage once and then stops (no infinite loop)", () => {
		const first = shouldRouteToTriage({
			assignee: "worker",
			labels: ["goal:trifle"],
			context: {},
		});
		expect(first).toEqual({
			route: true,
			role: "architect",
			attempt: 1,
			maxAttempts: 1,
		});

		const second = shouldRouteToTriage({
			assignee: "worker",
			labels: ["goal:trifle", "triage:guided"],
			context: { triage_count: 1 },
		});
		expect(second.route).toBe(false);
		expect(second.attempt).toBe(1);
	});

	it("respects per-step opt-out (max_triage_attempts: 0) and skips meta/architect tickets", () => {
		expect(
			shouldRouteToTriage({
				assignee: "worker",
				labels: [],
				context: { max_triage_attempts: 0 },
			}).route,
		).toBe(false);

		expect(
			resolveTriagePolicy({
				assignee: "architect",
				labels: ["step:verify_phase"],
				context: {},
			}).enabled,
		).toBe(false);

		expect(
			resolveTriagePolicy({
				assignee: "worker",
				labels: [],
				context: { triage_pending: true },
			}).enabled,
		).toBe(false);
	});

	it("supports custom triage roles from step/formula context and config", () => {
		const res = shouldRouteToTriage(
			{
				assignee: "worker",
				labels: [],
				context: { triage_role: "security-reviewer", max_triage_attempts: 2 },
			},
			{ triageRole: "architect", maxTriageAttempts: 1 },
		);
		expect(res).toEqual({
			route: true,
			role: "security-reviewer",
			attempt: 1,
			maxAttempts: 2,
		});
	});

	it("validates formula-level [triage] and step-level triage role/false in FormulaSchema & validator", () => {
		const parsed = FormulaSchema.parse({
			formula: "demo",
			description: "Demo formula with triage",
			triage: { agent: "architect", max_attempts: 1 },
			steps: [
				{
					id: "impl",
					title: "Implement",
					description: "Build feature",
					agent: "worker",
					verifier: "gatekeeper",
					triage: "custom-lead",
				},
				{
					id: "spike",
					title: "Spike",
					description: "Quick spike",
					agent: "worker",
					triage: false,
				},
			],
		});

		const validation = validateFormula(parsed, new Set(["worker", "gatekeeper", "architect"]));
		expect(validation.valid).toBe(true);
		expect(validation.issues.some((i) => i.message.includes("custom-lead"))).toBe(true);
		expect(validation.issues.some((i) => i.stepId === "spike")).toBe(false);
	});

	it("formats Architect Triage Guidance for the worker's next prompt", () => {
		const section = formatTriageGuidanceSection({
			context: {
				triage_history: [
					{
						attempt: 1,
						trigger: "worker_failed",
						role: "architect",
						decision: "reopen_with_guidance",
						diagnosis: "RETURN_NEUTRAL ignores imported return-type facts in planner.rs.",
						guidance: "Read imported return_type in crates/trifle-engine/src/planner.rs:142.",
						added_files: ["crates/trifle-engine/src/planner.rs"],
						resolved_at: new Date().toISOString(),
					},
				],
			},
		});
		expect(section).toContain("## Architect Triage Guidance (Attempt 1)");
		expect(section).toContain("RETURN_NEUTRAL");
		expect(section).toContain("crates/trifle-engine/src/planner.rs");
	});
});
