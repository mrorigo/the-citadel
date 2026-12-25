import type { PearlsClient } from "../../core/pearls";
import type { Conductor } from "../../services/conductor";
import { verifySignature } from "../../services/chatops/adapters";
import type { ChatOpsManager } from "../../services/chatops/manager";
import type { InboundDecisionReply } from "../../services/chatops/types";

export interface ChatOpsRouteContext {
	chatOps: ChatOpsManager;
	pearls: PearlsClient;
	conductor: Conductor;
	json: (data: unknown, status?: number) => Response;
}

export async function resolveInboundDecision(
	pearls: PearlsClient,
	conductor: Conductor,
	reply: InboundDecisionReply,
): Promise<{ ok: boolean; message?: string }> {
	try {
		const pearl = await pearls.get(reply.pearlId);
		const ctxObj = { ...(pearl.context || {}) } as Record<string, unknown>;
		const pending = ctxObj.pending_decision as
			| { id: string; question: string; options?: Array<{ id: string; label: string }> }
			| undefined;

		if (!pending) {
			return { ok: false, message: `No pending decision on ${reply.pearlId}` };
		}

		const pendingMeta = pending as {
			id: string;
			question: string;
			source?: string;
			options?: Array<{ id: string; label: string }>;
		};
		const isStuckDecision = pendingMeta.source === "stuck_sweeper";

		const resolution = {
			option_id: reply.optionId,
			free_text: reply.freeText,
			resolved_by: reply.resolvedBy,
			resolved_at: new Date().toISOString(),
			channel: reply.channel,
		};

		const existing = Array.isArray(ctxObj.decisions) ? ctxObj.decisions : [];
		ctxObj.decisions = [...existing, resolution];
		ctxObj.last_decision = resolution;
		delete ctxObj.pending_decision;
		if (isStuckDecision) {
			ctxObj.stale_recoveries = 0;
			ctxObj.stuck_reason = reply.optionId === "abort" ? "aborted_by_human" : null;
		}

		const nextStatus =
			isStuckDecision && reply.optionId === "abort" ? "needs_human" : "open";
		const removeLabels =
			nextStatus === "needs_human"
				? ["hitl", "hitl:decision", "escalation"]
				: ["hitl", "hitl:decision", "escalation", "needs_human"];

		const updated = await pearls.update(reply.pearlId, {
			status: nextStatus,
			context: ctxObj,
			// @ts-expect-error remove_labels is supported by PearlsClient.update
			remove_labels: removeLabels,
		});

		const summary = reply.optionId
			? `option '${reply.optionId}'`
			: `note: ${reply.freeText || "(empty)"}`;
		await pearls
			.addComment(
				reply.pearlId,
				`Decision resolved via ${reply.channel} by ${reply.resolvedBy}: ${summary}`,
			)
			.catch(() => {});

		conductor.emitEvent("decision:resolved", {
			pearlId: reply.pearlId,
			resolution,
			pearl: updated,
		});
		conductor.emitEvent("pearl:updated", {
			pearlId: reply.pearlId,
			pearl: updated,
		});

		return { ok: true, message: `Resolved ${reply.pearlId}` };
	} catch (err) {
		return { ok: false, message: err instanceof Error ? err.message : String(err) };
	}
}

export async function handleChatOpsRoutes(
	ctx: ChatOpsRouteContext,
	req: Request,
	path: string,
	method: string,
): Promise<Response | null> {
	if (method === "POST" && path === "/api/chatops/test") {
		const adapters = ctx.chatOps.getAdapterNames();
		if (adapters.length === 0) {
			return ctx.json({ sent: false, adapters: [], error: "No ChatOps adapters enabled" }, 400);
		}
		await ctx.chatOps.notifyStatus({
			pearlId: "test",
			title: "Citadel ChatOps Test",
			event: "test",
			summary: "Notifications are connected and working.",
		});
		return ctx.json({ sent: true, adapters });
	}

	if (method === "POST" && path === "/api/chatops/callback") {
		const secret = ctx.chatOps.getCallbackSecret();
		if (!secret) {
			return ctx.json({ error: "ChatOps callbackSecret is not configured" }, 403);
		}
		const rawBody = await req.text();
		const sig = req.headers.get("x-citadel-signature");
		if (!verifySignature(secret, rawBody, sig)) {
			return ctx.json({ error: "Invalid signature" }, 401);
		}
		let parsed: { pearlId?: string; optionId?: string; freeText?: string; resolvedBy?: string };
		try {
			parsed = JSON.parse(rawBody);
		} catch {
			return ctx.json({ error: "Invalid JSON payload" }, 400);
		}
		if (!parsed.pearlId || (!parsed.optionId && !parsed.freeText)) {
			return ctx.json({ error: "Missing pearlId or optionId/freeText" }, 400);
		}
		const result = await resolveInboundDecision(ctx.pearls, ctx.conductor, {
			pearlId: parsed.pearlId,
			optionId: parsed.optionId,
			freeText: parsed.freeText,
			resolvedBy: parsed.resolvedBy || "webhook",
			channel: "webhook",
		});
		return ctx.json(result, result.ok ? 200 : 400);
	}

	return null;
}
