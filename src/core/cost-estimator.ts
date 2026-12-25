import type { RuntimeUsageMetrics } from "../runtimes/types";

export interface ModelPricing {
	inputPerMillion: number;
	outputPerMillion: number;
}

const MODEL_PRICING_RULES: Array<{ pattern: RegExp; pricing: ModelPricing }> = [
	// Local / Ollama models
	{ pattern: /^(ollama|llama|qwen|deepseek-r1|mistral|phi|gemma|codellama)/i, pricing: { inputPerMillion: 0, outputPerMillion: 0 } },
	// OpenAI / Codex models
	{ pattern: /gpt-6-luna|luna/i, pricing: { inputPerMillion: 0.1, outputPerMillion: 0.5 } },
	{ pattern: /gpt-6\.3-astra|astra/i, pricing: { inputPerMillion: 8.0, outputPerMillion: 40.0 } },
	{ pattern: /gpt-5\.?2|gpt-5(?![a-z0-9-]*mini)/i, pricing: { inputPerMillion: 2.5, outputPerMillion: 10.0 } },
	{ pattern: /gpt-5-mini|gpt-4o-mini|o4-mini|o3-mini/i, pricing: { inputPerMillion: 0.15, outputPerMillion: 0.6 } },
	{ pattern: /gpt-4o|o3\b/i, pricing: { inputPerMillion: 2.5, outputPerMillion: 10.0 } },
	// Anthropic Claude models
	{ pattern: /claude.*opus/i, pricing: { inputPerMillion: 15.0, outputPerMillion: 75.0 } },
	{ pattern: /claude.*sonnet/i, pricing: { inputPerMillion: 3.0, outputPerMillion: 15.0 } },
	{ pattern: /claude.*haiku/i, pricing: { inputPerMillion: 0.8, outputPerMillion: 4.0 } },
	// Google Gemini models
	{ pattern: /gemini.*flash-lite/i, pricing: { inputPerMillion: 0.075, outputPerMillion: 0.3 } },
	{ pattern: /gemini.*flash/i, pricing: { inputPerMillion: 0.15, outputPerMillion: 0.6 } },
	{ pattern: /gemini.*pro/i, pricing: { inputPerMillion: 1.25, outputPerMillion: 10.0 } },
];

export function lookupModelPricing(model?: string | null, runtime?: string | null): ModelPricing | null {
	if (!model) return null;
	if (runtime === "ollama" || model.startsWith("ollama/")) {
		return { inputPerMillion: 0, outputPerMillion: 0 };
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
	const outTok = usage.outputTokens ?? 0;
	if (inTok > 0 || outTok > 0) {
		const cost =
			(inTok / 1_000_000) * pricing.inputPerMillion +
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
