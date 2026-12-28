import type { RuntimeUsageMetrics } from "../runtimes/types";

export interface ModelPricing {
	inputPerMillion: number;
	outputPerMillion: number;
	/** Defaults to 10% of inputPerMillion (90% prompt-cache discount) when omitted. */
	cachedInputPerMillion?: number;
}

const MODEL_PRICING_RULES: Array<{ pattern: RegExp; pricing: ModelPricing }> = [
	// Local open-weight models (runtime === "ollama" and "ollama/*" are also handled in lookupModelPricing)
	{
		pattern: /^(llama|qwen|deepseek-r1|mistral|phi|gemma|codellama)/i,
		pricing: { inputPerMillion: 0, outputPerMillion: 0, cachedInputPerMillion: 0 },
	},
	// OpenAI / Codex GPT-6 series (list rates, standard context)
	{
		pattern: /gpt-6(?:\.\d+)?-luna|\bluna\b/i,
		pricing: { inputPerMillion: 0.1, outputPerMillion: 0.5, cachedInputPerMillion: 0.01 },
	},
	{
		pattern: /gpt-6(?:\.\d+)?-terra|\bterra\b/i,
		pricing: { inputPerMillion: 1.0, outputPerMillion: 5.0, cachedInputPerMillion: 0.05 },
	},
	{
		pattern: /gpt-6(?:\.\d+)?-sol|\bsol\b/i,
		pricing: { inputPerMillion: 2.0, outputPerMillion: 10.0, cachedInputPerMillion: 0.1 },
	},
	{
		pattern: /gpt-6(?:\.\d+)?-astra|\bastra\b/i,
		pricing: { inputPerMillion: 8.0, outputPerMillion: 40.0, cachedInputPerMillion: 0.4 },
	},
	// OpenAI GPT-5 / GPT-4 / o-series
	{
		pattern: /gpt-5\.4/i,
		pricing: { inputPerMillion: 2.5, outputPerMillion: 15.0, cachedInputPerMillion: 0.25 },
	},
	{
		pattern: /gpt-5(?:\.\d+)?-mini|gpt-4o-mini|o4-mini|o3-mini/i,
		pricing: { inputPerMillion: 0.15, outputPerMillion: 0.6, cachedInputPerMillion: 0.015 },
	},
	{
		pattern: /gpt-5(?:\.\d+)?/i,
		pricing: { inputPerMillion: 1.25, outputPerMillion: 10.0, cachedInputPerMillion: 0.125 },
	},
	{
		pattern: /gpt-4o|o3\b/i,
		pricing: { inputPerMillion: 2.5, outputPerMillion: 10.0, cachedInputPerMillion: 0.25 },
	},
	// Anthropic Claude 5.x (Fable) & 4.5 / 4.6 (and legacy 4.0/3.x)
	{
		pattern: /claude.*fable|\bfable\b/i,
		pricing: { inputPerMillion: 8.0, outputPerMillion: 40.0, cachedInputPerMillion: 0.2 },
	},
	{
		pattern: /claude.*opus.*4\.[56]|claude-opus-4-[56]/i,
		pricing: { inputPerMillion: 5.0, outputPerMillion: 25.0, cachedInputPerMillion: 0.5 },
	},
	{
		pattern: /claude.*opus/i,
		pricing: { inputPerMillion: 15.0, outputPerMillion: 75.0, cachedInputPerMillion: 1.5 },
	},
	{
		pattern: /claude.*sonnet/i,
		pricing: { inputPerMillion: 3.0, outputPerMillion: 15.0, cachedInputPerMillion: 0.3 },
	},
	{
		pattern: /claude.*haiku.*4\.[56]|claude-haiku-4-[56]/i,
		pricing: { inputPerMillion: 1.0, outputPerMillion: 5.0, cachedInputPerMillion: 0.1 },
	},
	{
		pattern: /claude.*haiku/i,
		pricing: { inputPerMillion: 0.8, outputPerMillion: 4.0, cachedInputPerMillion: 0.08 },
	},
	// Google Gemini 4 (Carbon / Neon / Helium / Hydrogen), 3.x & 2.5
	{
		pattern: /gemini.*carbon/i,
		pricing: { inputPerMillion: 4.0, outputPerMillion: 20.0, cachedInputPerMillion: 0.2 },
	},
	{
		pattern: /gemini.*neon/i,
		pricing: { inputPerMillion: 3.0, outputPerMillion: 15.0, cachedInputPerMillion: 0.15 },
	},
	{
		pattern: /gemini.*(helium|hydrogen)/i,
		pricing: { inputPerMillion: 1.5, outputPerMillion: 7.5, cachedInputPerMillion: 0.075 },
	},
	{
		pattern: /gemini-2\.5.*flash-lite/i,
		pricing: { inputPerMillion: 0.1, outputPerMillion: 0.4, cachedInputPerMillion: 0.01 },
	},
	{
		pattern: /gemini.*flash-lite/i,
		pricing: { inputPerMillion: 0.25, outputPerMillion: 1.5, cachedInputPerMillion: 0.025 },
	},
	{
		pattern: /gemini-2\.5.*flash/i,
		pricing: { inputPerMillion: 0.3, outputPerMillion: 2.5, cachedInputPerMillion: 0.03 },
	},
	{
		pattern: /gemini.*flash/i,
		pricing: { inputPerMillion: 0.75, outputPerMillion: 3.75, cachedInputPerMillion: 0.075 },
	},
	{
		pattern: /gemini-2\.5.*pro/i,
		pricing: { inputPerMillion: 1.25, outputPerMillion: 10.0, cachedInputPerMillion: 0.125 },
	},
	{
		pattern: /gemini.*pro/i,
		pricing: { inputPerMillion: 2.0, outputPerMillion: 12.0, cachedInputPerMillion: 0.2 },
	},
];

export function lookupModelPricing(model?: string | null, runtime?: string | null): ModelPricing | null {
	if (!model) return null;
	if (
		runtime === "ollama" ||
		runtime === "ollama-opencode" ||
		model.startsWith("ollama/") ||
		model.startsWith("ollama:")
	) {
		return { inputPerMillion: 0, outputPerMillion: 0, cachedInputPerMillion: 0 };
	}
	for (const rule of MODEL_PRICING_RULES) {
		if (rule.pattern.test(model)) {
			return rule.pricing;
		}
	}
	return null;
}

export function estimateUsageCostUsd(
	usage: RuntimeUsageMetrics | undefined,
	model?: string | null,
	runtime?: string | null,
): { costUsd: number; estimated: boolean } {
	if (!usage) return { costUsd: 0, estimated: false };
	if (typeof usage.costUsd === "number" && Number.isFinite(usage.costUsd) && usage.costUsd > 0) {
		return { costUsd: usage.costUsd, estimated: false };
	}

	const pricing = lookupModelPricing(model, runtime);
	if (!pricing) return { costUsd: 0, estimated: false };

	const inTok = usage.inputTokens ?? 0;
	const cachedTok = usage.cachedInputTokens ?? 0;
	const outTok = usage.outputTokens ?? 0;
	if (inTok > 0 || cachedTok > 0 || outTok > 0) {
		const cachedRate = pricing.cachedInputPerMillion ?? pricing.inputPerMillion * 0.1;
		const cost =
			(inTok / 1_000_000) * pricing.inputPerMillion +
			(cachedTok / 1_000_000) * cachedRate +
			(outTok / 1_000_000) * pricing.outputPerMillion;
		return { costUsd: Number(cost.toFixed(6)), estimated: true };
	}

	// Fallback when ACP only reports aggregate context `usedTokens` (assume 85% input / 15% output)
	const used = usage.usedTokens ?? 0;
	if (used > 0) {
		const estIn = used * 0.85;
		const estOut = used * 0.15;
		const cost =
			(estIn / 1_000_000) * pricing.inputPerMillion +
			(estOut / 1_000_000) * pricing.outputPerMillion;
		return { costUsd: Number(cost.toFixed(6)), estimated: true };
	}

	return { costUsd: 0, estimated: false };
}
