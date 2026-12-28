import { describe, expect, test } from "bun:test";
import { estimateUsageCostUsd, lookupModelPricing } from "../../src/core/cost-estimator";

describe("estimateUsageCostUsd", () => {
	test("resolves current published pricing for GPT-6, GPT-5.4, Claude 4.6, and Gemini 3", () => {
		expect(lookupModelPricing("gpt-6.2-sol")).toEqual({
			inputPerMillion: 2.0,
			outputPerMillion: 10.0,
			cachedInputPerMillion: 0.1,
		});
		expect(lookupModelPricing("gpt-5.4")).toEqual({
			inputPerMillion: 2.5,
			outputPerMillion: 15.0,
			cachedInputPerMillion: 0.25,
		});
		expect(lookupModelPricing("claude-opus-4-6")).toEqual({
			inputPerMillion: 5.0,
			outputPerMillion: 25.0,
			cachedInputPerMillion: 0.5,
		});
		expect(lookupModelPricing("gemini-3.1-pro")).toEqual({
			inputPerMillion: 2.0,
			outputPerMillion: 12.0,
			cachedInputPerMillion: 0.2,
		});
		expect(lookupModelPricing("claude-fable-5-2")).toEqual({
			inputPerMillion: 8.0,
			outputPerMillion: 40.0,
			cachedInputPerMillion: 0.2,
		});
		expect(lookupModelPricing("gemini-4-carbon")).toEqual({
			inputPerMillion: 4.0,
			outputPerMillion: 20.0,
			cachedInputPerMillion: 0.2,
		});
		expect(lookupModelPricing("gemini-4-neon")).toEqual({
			inputPerMillion: 3.0,
			outputPerMillion: 15.0,
			cachedInputPerMillion: 0.15,
		});
		expect(lookupModelPricing("gemini-helium")).toEqual({
			inputPerMillion: 1.5,
			outputPerMillion: 7.5,
			cachedInputPerMillion: 0.075,
		});
		expect(lookupModelPricing("qwen2.5-coder", "ollama-opencode")).toEqual({
			inputPerMillion: 0,
			outputPerMillion: 0,
			cachedInputPerMillion: 0,
		});
	});

	test("uses direct provider costUsd verbatim when present", () => {
		const res = estimateUsageCostUsd({ costUsd: 0.42, usedTokens: 100_000 }, "gpt-6-luna");
		expect(res).toEqual({ costUsd: 0.42, estimated: false });
	});

	test("applies 90% prompt-cache discount to cachedInputTokens", () => {
		// gpt-6-luna: $0.10/1M input, $0.01/1M cached input, $0.50/1M output
		const res = estimateUsageCostUsd(
			{
				inputTokens: 1_000_000,
				cachedInputTokens: 10_000_000,
				outputTokens: 1_000_000,
			},
			"gpt-6-luna",
		);
		// 0.10 + 0.10 + 0.50 = 0.70
		expect(res).toEqual({ costUsd: 0.7, estimated: true });
	});

	test("falls back to 85/15 split when only usedTokens is provided", () => {
		const res = estimateUsageCostUsd({ usedTokens: 1_000_000 }, "gpt-6-luna");
		// 0.85 * 0.10 + 0.15 * 0.50 = 0.085 + 0.075 = 0.16
		expect(res).toEqual({ costUsd: 0.16, estimated: true });
	});
});
