import { createHmac, timingSafeEqual } from "node:crypto";
import { logger } from "../../core/logger";
import type {
	ChatOpsAdapter,
	DecisionNotification,
	DecisionReplyHandler,
	StatusNotification,
} from "./types";

export function signPayload(secret: string, body: string): string {
	return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

export function verifySignature(secret: string, body: string, signature: string | null): boolean {
	if (!signature) return false;
	const expected = signPayload(secret, body);
	const a = Buffer.from(expected);
	const b = Buffer.from(signature);
	if (a.length !== b.length) return false;
	return timingSafeEqual(a, b);
}

// --- 1. Generic Webhook Adapter ---

export class WebhookAdapter implements ChatOpsAdapter {
	readonly name = "webhook";
	constructor(
		private url: string,
		private secret?: string,
	) {}

	private async post(payload: Record<string, unknown>): Promise<void> {
		const body = JSON.stringify(payload);
		const headers: Record<string, string> = { "Content-Type": "application/json" };
		if (this.secret) {
			headers["X-Citadel-Signature"] = signPayload(this.secret, body);
		}
		const res = await fetch(this.url, { method: "POST", headers, body });
		if (!res.ok) {
			throw new Error(`Webhook POST failed (${res.status}): ${await res.text()}`);
		}
	}

	async notifyDecision(payload: DecisionNotification): Promise<void> {
		await this.post({ type: "decision.requested", ...payload });
	}

	async notifyStatus(payload: StatusNotification): Promise<void> {
		await this.post({ type: `ticket.${payload.event}`, ...payload });
	}
}

// --- 2. Telegram Bot Adapter (outbound + bidirectional getUpdates long-polling) ---

export class TelegramAdapter implements ChatOpsAdapter {
	readonly name = "telegram";
	private pollAbort: AbortController | null = null;
	private offset = 0;

	constructor(
		private botToken: string,
		private chatId: string,
		private pollEnabled = true,
	) {}

	private apiUrl(method: string): string {
		return `https://api.telegram.org/bot${this.botToken}/${method}`;
	}

	private async callApi(method: string, body: Record<string, unknown>): Promise<any> {
		const res = await fetch(this.apiUrl(method), {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
		const data = (await res.json()) as { ok: boolean; description?: string; result?: unknown };
		if (!data.ok) {
			throw new Error(`Telegram ${method} failed: ${data.description || res.status}`);
		}
		return data.result;
	}

	async notifyDecision(payload: DecisionNotification): Promise<void> {
		const lines = [
			`🔔 *Needs You: ${payload.title}* (\`${payload.pearlId}\`)`,
			"",
			payload.question,
		];
		if (payload.deepLink) lines.push("", `[Open in Sisyphus](${payload.deepLink})`);

		const inline_keyboard = payload.options.map((opt) => [
			{
				text: `${opt.recommended ? "★ " : ""}${opt.label}`,
				callback_data: `dec:${payload.pearlId}:${opt.id}`.slice(0, 64),
			},
		]);

		await this.callApi("sendMessage", {
			chat_id: this.chatId,
			text: lines.join("\n"),
			parse_mode: "Markdown",
			reply_markup: inline_keyboard.length > 0 ? { inline_keyboard } : undefined,
		});
	}

	async notifyStatus(payload: StatusNotification): Promise<void> {
		const icon = payload.event === "completed" ? "✅" : payload.event === "failed" ? "❌" : "🧪";
		const lines = [`${icon} *${payload.title}* (\`${payload.pearlId}\`)`];
		if (payload.summary) lines.push(payload.summary);
		if (payload.deepLink) lines.push(`[Open in Sisyphus](${payload.deepLink})`);
		await this.callApi("sendMessage", {
			chat_id: this.chatId,
			text: lines.join("\n"),
			parse_mode: "Markdown",
		});
	}

	start(onReply: DecisionReplyHandler): void {
		if (!this.pollEnabled || this.pollAbort) return;
		this.pollAbort = new AbortController();
		void this.pollLoop(onReply, this.pollAbort.signal);
	}

	stop(): void {
		this.pollAbort?.abort();
		this.pollAbort = null;
	}

	private sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
		if (signal.aborted) return Promise.resolve();
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				signal.removeEventListener("abort", onAbort);
				resolve();
			}, ms);
			const onAbort = () => {
				clearTimeout(timer);
				resolve();
			};
			signal.addEventListener("abort", onAbort, { once: true });
		});
	}

	private async pollLoop(onReply: DecisionReplyHandler, signal: AbortSignal): Promise<void> {
		while (!signal.aborted) {
			try {
				const res = await fetch(
					`${this.apiUrl("getUpdates")}?timeout=25&offset=${this.offset}`,
					{ signal },
				);
				const data = (await res.json()) as { ok: boolean; result?: any[]; description?: string };
				if (data.ok && Array.isArray(data.result)) {
					for (const upd of data.result) {
						if (signal.aborted) break;
						this.offset = Math.max(this.offset, Number(upd.update_id || 0) + 1);
						await this.handleUpdate(upd, onReply);
					}
				} else if (!data.ok) {
					logger.warn(`[ChatOps:telegram] getUpdates returned ok=false: ${data.description || "unknown"}`);
					await this.sleepAbortable(3000, signal);
				}
			} catch (err) {
				if (signal.aborted) break;
				logger.warn(`[ChatOps:telegram] poll error: ${String(err)}`);
				await this.sleepAbortable(3000, signal);
			}
		}
	}

	async handleUpdate(upd: any, onReply: DecisionReplyHandler): Promise<void> {
		if (upd.callback_query) {
			const cq = upd.callback_query;
			const fromChat = String(cq.message?.chat?.id ?? "");
			if (fromChat !== String(this.chatId)) return;
			const data = String(cq.data || "");
			if (!data.startsWith("dec:")) return;
			const [, pearlId, optionId] = data.split(":");
			if (!pearlId || !optionId) return;
			const who = cq.from?.username ? `telegram:@${cq.from.username}` : `telegram:${cq.from?.id}`;
			const result = await onReply({ pearlId, optionId, resolvedBy: who, channel: "telegram" });
			await this.callApi("answerCallbackQuery", {
				callback_query_id: cq.id,
				text: result.ok ? `Resolved ${pearlId} (${optionId})` : result.message || "Failed",
			}).catch(() => {});
			return;
		}

		if (upd.message?.text) {
			const fromChat = String(upd.message.chat?.id ?? "");
			if (fromChat !== String(this.chatId)) return;
			const text = String(upd.message.text).trim();
			const match = text.match(/^\/reply\s+(\S+)\s+(.+)$/i);
			if (!match?.[1] || !match?.[2]) return;
			const who = upd.message.from?.username
				? `telegram:@${upd.message.from.username}`
				: `telegram:${upd.message.from?.id}`;
			const result = await onReply({
				pearlId: match[1],
				freeText: match[2].trim(),
				resolvedBy: who,
				channel: "telegram",
			});
			await this.callApi("sendMessage", {
				chat_id: this.chatId,
				text: result.ok ? `✅ Resolved ${match[1]}` : `⚠️ ${result.message || "Could not resolve"}`,
			}).catch(() => {});
		}
	}
}

// --- 3. Slack Adapter (Incoming Webhook OR Bot Token + optional Socket Mode) ---

export function buildSlackDecisionBlocks(payload: DecisionNotification): unknown[] {
	const blocks: unknown[] = [
		{
			type: "section",
			text: {
				type: "mrkdwn",
				text: `*Needs You:* ${payload.title} (\`${payload.pearlId}\`)\n${payload.question}${
					payload.deepLink ? `\n<${payload.deepLink}|Open in Sisyphus>` : ""
				}`,
			},
		},
	];
	if (payload.options.length > 0) {
		blocks.push({
			type: "actions",
			elements: payload.options.slice(0, 5).map((opt) => ({
				type: "button",
				text: { type: "plain_text", text: opt.label.slice(0, 75) },
				style: opt.recommended ? "primary" : undefined,
				action_id: `citadel_dec_${opt.id}`,
				value: JSON.stringify({ pearlId: payload.pearlId, optionId: opt.id }),
			})),
		});
	}
	return blocks;
}

export class SlackAdapter implements ChatOpsAdapter {
	readonly name = "slack";
	private ws: WebSocket | null = null;
	private stopped = false;
	private connecting = false;
	private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

	constructor(
		private opts: {
			webhookUrl?: string;
			botToken?: string;
			appToken?: string;
			channelId?: string;
		},
	) {}

	async notifyDecision(payload: DecisionNotification): Promise<void> {
		const blocks = buildSlackDecisionBlocks(payload);
		const text = `Needs You: ${payload.title} (${payload.pearlId}) — ${payload.question}`;
		await this.send(text, blocks);
	}

	async notifyStatus(payload: StatusNotification): Promise<void> {
		const text = `${payload.event.toUpperCase()}: ${payload.title} (${payload.pearlId})${
			payload.summary ? ` — ${payload.summary}` : ""
		}`;
		await this.send(text);
	}

	private async send(text: string, blocks?: unknown[]): Promise<void> {
		if (this.opts.botToken && this.opts.channelId) {
			const res = await fetch("https://slack.com/api/chat.postMessage", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${this.opts.botToken}`,
				},
				body: JSON.stringify({ channel: this.opts.channelId, text, blocks }),
			});
			const data = (await res.json()) as { ok: boolean; error?: string };
			if (!data.ok) throw new Error(`Slack chat.postMessage failed: ${data.error}`);
			return;
		}
		if (this.opts.webhookUrl) {
			const res = await fetch(this.opts.webhookUrl, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ text, blocks }),
			});
			if (!res.ok) throw new Error(`Slack webhook failed (${res.status})`);
		}
	}

	async start(onReply: DecisionReplyHandler): Promise<void> {
		if (!this.opts.appToken || this.connecting || this.ws) return;
		this.stopped = false;
		this.connecting = true;
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
		try {
			const res = await fetch("https://slack.com/api/apps.connections.open", {
				method: "POST",
				headers: { Authorization: `Bearer ${this.opts.appToken}` },
			});
			if (this.stopped) return;
			const data = (await res.json()) as { ok: boolean; url?: string; error?: string };
			if (this.stopped) return;
			if (!data.ok || !data.url) {
				logger.warn(`[ChatOps:slack] Socket Mode open failed: ${data.error}`);
				return;
			}
			const ws = new WebSocket(data.url);
			this.ws = ws;
			ws.onmessage = async (event) => {
				if (this.ws !== ws || this.stopped) return;
				try {
					const msg = JSON.parse(String(event.data)) as {
						envelope_id?: string;
						type?: string;
						payload?: any;
					};
					if (msg.envelope_id) {
						ws.send(JSON.stringify({ envelope_id: msg.envelope_id }));
					}
					if (msg.type === "interactive" && msg.payload?.actions?.[0]?.value) {
						const parsed = JSON.parse(msg.payload.actions[0].value) as {
							pearlId?: string;
							optionId?: string;
						};
						if (parsed.pearlId && parsed.optionId) {
							const who = `slack:${msg.payload.user?.username || msg.payload.user?.id || "user"}`;
							await onReply({
								pearlId: parsed.pearlId,
								optionId: parsed.optionId,
								resolvedBy: who,
								channel: "slack",
							});
						}
					}
				} catch (err) {
					logger.warn(`[ChatOps:slack] message parse error: ${String(err)}`);
				}
			};
			ws.onclose = () => {
				if (this.ws !== ws) return;
				this.ws = null;
				if (!this.stopped) {
					if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
					this.reconnectTimer = setTimeout(() => {
						this.reconnectTimer = null;
						if (!this.stopped) void this.start(onReply);
					}, 5000);
				}
			};
		} catch (err) {
			logger.warn(`[ChatOps:slack] Socket Mode error: ${String(err)}`);
		} finally {
			this.connecting = false;
		}
	}

	stop(): void {
		this.stopped = true;
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
		const prev = this.ws;
		this.ws = null;
		prev?.close();
	}
}
