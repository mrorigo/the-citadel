import { describe, expect, it } from "bun:test";
import {
	AUTONOMY_PRESETS,
	evaluateAutonomyPolicy,
	resolveEffectiveAutonomyPolicy,
} from "../../src/core/autonomy";

describe("Autonomy Presets & Effective Policy", () => {
	it("resolves named presets with expected fences and flags", () => {
		const strict = resolveEffectiveAutonomyPolicy({ preset: "strict-review" });
		expect(strict.preset).toBe("strict-review");
		expect(strict.policy.maxFilesChanged).toBe(15);
		expect(strict.policy.autoMerge).toBe(false);
		expect(strict.summary).toContain("Strict Review");

		const lightsOut = resolveEffectiveAutonomyPolicy({ preset: "lights-out-safe" });
		expect(lightsOut.preset).toBe("lights-out-safe");
		expect(lightsOut.policy.lightsOut).toBe(true);
		expect(lightsOut.policy.autoMerge).toBe(true);

		const remote = resolveEffectiveAutonomyPolicy({ preset: "remote-worker-sandboxed" });
		expect(remote.policy.preferredRuntime).toBe("remote");
		expect(remote.policy.autoMerge).toBe(false);
	});

	it("applies per-ticket preset overrides cleanly", () => {
		const effective = resolveEffectiveAutonomyPolicy(
			{ preset: "trusted-local", maxFilesChanged: 40 },
			"strict-review",
		);
		expect(effective.preset).toBe("strict-review");
		expect(effective.policy.maxFilesChanged).toBe(15);

		const evalRes = evaluateAutonomyPolicy(["package.json"], effective.policy, true);
		expect(evalRes.requiresHumanApproval).toBe(true);
		expect(evalRes.matchedFiles).toEqual(["package.json"]);
		expect(Object.keys(AUTONOMY_PRESETS)).toHaveLength(4);
	});
});
