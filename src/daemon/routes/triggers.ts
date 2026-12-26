import type { TriggerManager } from "../../services/trigger-manager";

export interface TriggerRouteContext {
	triggerManager: TriggerManager;
	json: (data: unknown, status?: number) => Response;
}

export async function handleTriggerRoutes(
	ctx: TriggerRouteContext,
	req: Request,
	path: string,
	method: string,
): Promise<Response | null> {
	if (method === "GET" && path === "/api/triggers") {
		const cfg = ctx.triggerManager.getConfig();
		return ctx.json({
			enabled: cfg.enabled,
			hasWebhookSecret: Boolean(cfg.webhookSecret),
			webhooks: cfg.webhooks,
			schedules: cfg.schedules,
			history: ctx.triggerManager.listHistory(50),
		});
	}

	const runSchedMatch = path.match(/^\/api\/triggers\/schedules\/([^/]+)\/run$/);
	if (method === "POST" && runSchedMatch?.[1]) {
		const id = decodeURIComponent(runSchedMatch[1]);
		try {
			const res = await ctx.triggerManager.fireScheduleNow(id);
			return ctx.json(res, 201);
		} catch (err) {
			return ctx.json({ error: err instanceof Error ? err.message : String(err) }, 404);
		}
	}

	const webhookMatch = path.match(/^\/api\/triggers\/webhook\/(github|generic)$/);
	if (method === "POST" && webhookMatch?.[1]) {
		const source = webhookMatch[1] as "github" | "generic";
		const rawBody = await req.text();
		let payload: Record<string, any> = {};
		try {
			payload = rawBody ? (JSON.parse(rawBody) as Record<string, any>) : {};
		} catch {
			return ctx.json({ error: "Invalid JSON webhook payload" }, 400);
		}
		const event =
			req.headers.get("x-github-event") ||
			req.headers.get("x-citadel-event") ||
			String(payload.event || "generic");
		const signatureHeader =
			req.headers.get("x-hub-signature-256") || req.headers.get("x-citadel-signature");

		const res = await ctx.triggerManager.handleWebhook({
			source,
			event,
			rawBody,
			payload,
			signatureHeader,
		});
		if (!res.ok) {
			return ctx.json(res, res.error === "Invalid webhook signature" ? 401 : 400);
		}
		return ctx.json(res, res.triggered.length > 0 ? 201 : 200);
	}

	return null;
}
