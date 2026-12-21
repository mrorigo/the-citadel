import { tool } from "ai";
import { z } from "zod";
import type { AgentContext } from "../core/agent";
import { logger } from "../core/logger";
import {
	DecisionOptionSchema,
	type DecisionRequest,
	type PearlsClient,
	getPearls,
} from "../core/pearls";

export const AskDecisionInputSchema = z.object({
	question: z.string().min(3).describe("The clear, concise question requiring a human decision"),
	options: z
		.array(DecisionOptionSchema)
		.min(2)
		.describe("Structured multiple-choice options (mark one as recommended: true when appropriate)"),
	context_refs: z
		.array(z.string())
		.optional()
		.describe("Optional file paths, diffs, or URLs relevant to the decision"),
	allow_free_text: z.boolean().optional().default(true),
});

export type AskDecisionInput = z.infer<typeof AskDecisionInputSchema>;

export async function requestHumanDecision(
	pearlId: string,
	input: AskDecisionInput,
	pearlsClient?: PearlsClient,
	onRequested?: (pearlId: string, decision: DecisionRequest) => void,
): Promise<{ status: "needs_human"; decision: DecisionRequest; message: string }> {
	const pearls = pearlsClient || getPearls();
	const current = await pearls.get(pearlId);

	const decision: DecisionRequest = {
		id: `dec-${Date.now().toString(36)}`,
		question: input.question,
		options: input.options,
		context_refs: input.context_refs,
		allow_free_text: input.allow_free_text ?? true,
		created_at: new Date().toISOString(),
	};

	const existingContext = current.context || {};
	await pearls.update(pearlId, {
		status: "needs_human",
		context: {
			...existingContext,
			pending_decision: decision,
		},
	});

	await pearls.addComment(
		pearlId,
		`[Needs Human Decision] ${decision.question}\nOptions: ${decision.options
			.map((o) => `${o.id}: ${o.label}${o.recommended ? " (Recommended)" : ""}`)
			.join(" | ")}`,
	);

	logger.info(`[Decision] Requested human decision for ${pearlId}: ${decision.question}`, {
		pearlId,
		decisionId: decision.id,
	});

	onRequested?.(pearlId, decision);

	return {
		status: "needs_human",
		decision,
		message: "Decision requested. Execution paused until a human selects an option.",
	};
}

export function createAskDecisionTool(
	context: AgentContext,
	pearlsClient?: PearlsClient,
	onRequested?: (pearlId: string, decision: DecisionRequest) => void,
) {
	return tool({
		description:
			"Pause execution and present a structured multiple-choice Decision Card to the human when facing an ambiguous product, design, or security choice.",
		inputSchema: AskDecisionInputSchema,
		execute: async (args: AskDecisionInput) => {
			if (!context.pearlId) {
				throw new Error("ask_decision requires an active pearlId in context");
			}
			return requestHumanDecision(context.pearlId, args, pearlsClient, onRequested);
		},
	});
}
