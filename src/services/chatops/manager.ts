import type { CitadelConfig } from "../../config/schema";
import { logger } from "../../core/logger";
import { SlackAdapter, TelegramAdapter, WebhookAdapter } from "./adapters";
import type {
	ChatOpsAdapter,
	DecisionNotification,
	DecisionReplyHandler,
	StatusNotification,
} from "./types";

type NotificationsConfig = NonNullable<CitadelConfig["notifications"]>;

export class ChatOpsManager {
	private adapters: ChatOpsAdapter[] = [];
	private quietMode = false;
	private uiBaseUrl?: string;
	private callbackSecret?: string;
	private replyHandler?: DecisionReplyHandler;

	configure(cfg?: NotificationsConfig, replyHandler?: DecisionReplyHandler): void {
		this.stop();
		this.adapters = [];
		this.quietMode = Boolean(cfg?.quietMode);
		this.uiBaseUrl = cfg?.uiBaseUrl;
		this.callbackSecret = cfg?.callbackSecret;
		if (replyHandler) this.replyHandler = replyHandler;

		if (!cfg?.enabled) return;

		if (cfg.webhook?.enabled && cfg.webhook.url) {
			this.adapters.push(new WebhookAdapter(cfg.webhook.url, cfg.webhook.secret));
		}
		if (cfg.telegram?.enabled && cfg.telegram.botToken && cfg.telegram.chatId) {
			this.adapters.push(
				new TelegramAdapter(
					cfg.telegram.botToken,
					cfg.telegram.chatId,
					cfg.telegram.pollEnabled ?? true,
				),
			);
		}
		if (
			cfg.slack?.enabled &&
			(cfg.slack.webhookUrl || (cfg.slack.botToken && cfg.slack.channelId))
		) {
			this.adapters.push(new SlackAdapter(cfg.slack));
		}

		if (this.replyHandler) {
			for (const adapter of this.adapters) {
				try {
					void adapter.start?.(this.replyHandler);
				} catch (err) {
					logger.warn(`[ChatOps] Failed to start adapter ${adapter.name}: ${String(err)}`);
				}
			}
		}
	}

	getCallbackSecret(): string | undefined {
		return this.callbackSecret;
	}

	getAdapterNames(): string[] {
		return this.adapters.map((a) => a.name);
	}

	buildDeepLink(pearlId: string): string | undefined {
		if (!this.uiBaseUrl) return undefined;
		return `${this.uiBaseUrl.replace(/\/+$/, "")}/?pearl=${encodeURIComponent(pearlId)}`;
	}

	async notifyDecision(payload: DecisionNotification): Promise<void> {
		if (this.quietMode || this.adapters.length === 0) return;
		const enriched: DecisionNotification = {
			...payload,
			deepLink: payload.deepLink ?? this.buildDeepLink(payload.pearlId),
		};
		await Promise.allSettled(
			this.adapters.map(async (adapter) => {
				try {
					await adapter.notifyDecision(enriched);
				} catch (err) {
					logger.warn(`[ChatOps:${adapter.name}] notifyDecision failed: ${String(err)}`);
				}
			}),
		);
	}

	async notifyStatus(payload: StatusNotification): Promise<void> {
		if (this.quietMode && payload.event !== "test") return;
		if (this.adapters.length === 0) return;
		const enriched: StatusNotification = {
			...payload,
			deepLink: payload.deepLink ?? this.buildDeepLink(payload.pearlId),
		};
		await Promise.allSettled(
			this.adapters.map(async (adapter) => {
				try {
					await adapter.notifyStatus(enriched);
				} catch (err) {
					logger.warn(`[ChatOps:${adapter.name}] notifyStatus failed: ${String(err)}`);
				}
			}),
		);
	}

	stop(): void {
		for (const adapter of this.adapters) {
			try {
				void adapter.stop?.();
			} catch {
				// ignore
			}
		}
		this.adapters = [];
	}
}
