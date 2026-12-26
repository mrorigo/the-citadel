import { createHmac, timingSafeEqual } from "node:crypto";
import type { CitadelConfig } from "../config/schema";
import { logger } from "../core/logger";
import type { PearlsClient } from "../core/pearls";
import type { Conductor } from "./conductor";
import type { WorkflowEngine } from "./workflow-engine";

export type TriggersConfig = NonNullable<CitadelConfig["triggers"]>;

export interface TriggerFiringRecord {
	id: string;
	kind: "webhook" | "schedule";
	ruleId: string;
	formula: string;
	moleculeId?: string;
	status: "triggered" | "failed";
	detail: string;
	ts: number;
}

function matchCronField(field: string, value: number): boolean {
	const trimmed = field.trim();
	if (trimmed === "*") return true;
	for (const part of trimmed.split(",")) {
		const segment = part.trim();
		if (!segment) continue;
		if (segment.startsWith("*/")) {
			const step = Number.parseInt(segment.slice(2), 10);
			if (Number.isFinite(step) && step > 0 && value % step === 0) return true;
			continue;
		}
		if (segment.includes("-")) {
			const [startStr, endStr] = segment.split("-");
			const start = Number.parseInt(startStr || "", 10);
			const end = Number.parseInt(endStr || "", 10);
			if (Number.isFinite(start) && Number.isFinite(end) && value >= start && value <= end) {
				return true;
			}
			continue;
		}
		const exact = Number.parseInt(segment, 10);
		if (Number.isFinite(exact) && exact === value) return true;
	}
	return false;
}

export function matchesCron(expr: string, date: Date): boolean {
	const parts = expr.trim().split(/\s+/);
	if (parts.length !== 5) return false;
	const [minF, hourF, domF, monF, dowF] = parts;
	return (
		matchCronField(minF!, date.getMinutes()) &&
		matchCronField(hourF!, date.getHours()) &&
		matchCronField(domF!, date.getDate()) &&
		matchCronField(monF!, date.getMonth() + 1) &&
		matchCronField(dowF!, date.getDay())
	);
}

export function verifyWebhookSignature(
	rawBody: string,
	secret: string,
	signatureHeader: string | null,
): boolean {
	if (!signatureHeader) return false;
	const cleaned = signatureHeader.replace(/^sha256=/i, "").trim();
	const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
	if (cleaned.length !== expected.length) return false;
	try {
		return timingSafeEqual(Buffer.from(cleaned, "hex"), Buffer.from(expected, "hex"));
	} catch {
		return false;
	}
}

function getNestedValue(obj: Record<string, any>, path: string): string {
	const parts = path.split(".");
	let cur: any = obj;
	for (const p of parts) {
		if (cur == null || typeof cur !== "object") return "";
		cur = cur[p];
	}
	return cur == null ? "" : String(cur);
}

function renderVarsTemplate(
	template: Record<string, string> | undefined,
	payload: Record<string, any>,
): Record<string, string> {
	const vars: Record<string, string> = {};
	if (!template) {
		const title = payload.issue?.title || payload.pull_request?.title || payload.title || "";
		const body = payload.issue?.body || payload.pull_request?.body || payload.body || "";
		if (title) {
			vars.feature_name = String(title).slice(0, 60);
			vars.bug_slug = String(title)
				.toLowerCase()
				.replace(/[^a-z0-9]+/g, "-")
				.replace(/^-+|-+$/g, "")
				.slice(0, 40);
		}
		if (body) {
			vars.description = String(body);
			vars.symptoms = String(body);
		}
		return vars;
	}

	for (const [k, tpl] of Object.entries(template)) {
		vars[k] = tpl.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_m, path) =>
			getNestedValue(payload, path),
		);
	}
	return vars;
}

function extractLabels(payload: Record<string, any>): string[] {
	const out: string[] = [];
	if (typeof payload.label?.name === "string") out.push(payload.label.name);
	const list = payload.issue?.labels || payload.pull_request?.labels || payload.labels;
	if (Array.isArray(list)) {
		for (const item of list) {
			if (typeof item === "string") out.push(item);
			else if (typeof item?.name === "string") out.push(item.name);
		}
	}
	return out;
}

export class TriggerManager {
	private config: TriggersConfig | undefined;
	private workflowEngine: WorkflowEngine;
	private pearls: PearlsClient;
	private conductor: Conductor;
	private timer: Timer | null = null;
	private firedMinuteKeys = new Set<string>();
	private history: TriggerFiringRecord[] = [];

	constructor(deps: {
		workflowEngine: WorkflowEngine;
		pearls: PearlsClient;
		conductor: Conductor;
	}) {
		this.workflowEngine = deps.workflowEngine;
		this.pearls = deps.pearls;
		this.conductor = deps.conductor;
	}

	public configure(config: TriggersConfig | undefined): void {
		this.config = config;
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
		if (this.config?.enabled && this.config.schedules.some((s) => s.enabled)) {
			this.timer = setInterval(() => {
				void this.tickSchedules(new Date());
			}, 30_000);
		}
	}

	public stop(): void {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
	}

	public getConfig(): TriggersConfig {
		return (
			this.config || {
				enabled: false,
				webhooks: [],
				schedules: [],
			}
		);
	}

	public listHistory(limit = 50): TriggerFiringRecord[] {
		return this.history.slice(-limit).reverse();
	}

	private recordHistory(entry: Omit<TriggerFiringRecord, "id" | "ts">): TriggerFiringRecord {
		const full: TriggerFiringRecord = {
			...entry,
			id: `trg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
			ts: Date.now(),
		};
		this.history.push(full);
		if (this.history.length > 200) {
			this.history = this.history.slice(-200);
		}
		return full;
	}

	private async instantiateWithPreset(
		formula: string,
		vars: Record<string, string>,
		autonomyPreset?: string,
	): Promise<string> {
		await this.workflowEngine.init();
		const moleculeId = await this.workflowEngine.instantiateFormula(formula, vars);
		if (autonomyPreset) {
			const all = await this.pearls.getAll();
			const targets = all.filter((p) => p.id === moleculeId || p.parent === moleculeId);
			for (const p of targets) {
				await this.pearls.update(p.id, {
					context: { ...(p.context || {}), autonomy_preset: autonomyPreset },
				});
			}
		}
		this.conductor.emitEvent("pearl:updated", { pearlId: moleculeId, formula });
		return moleculeId;
	}

	public async tickSchedules(now: Date): Promise<string[]> {
		if (!this.config?.enabled) return [];
		const minuteKey = `${now.getUTCFullYear()}-${now.getUTCMonth()}-${now.getUTCDate()}-${now.getUTCHours()}-${now.getUTCMinutes()}`;
		const triggered: string[] = [];

		for (const sched of this.config.schedules) {
			if (!sched.enabled) continue;
			const dedupeKey = `${sched.id}@${minuteKey}`;
			if (this.firedMinuteKeys.has(dedupeKey)) continue;
			if (!matchesCron(sched.cron, now)) continue;

			this.firedMinuteKeys.add(dedupeKey);
			try {
				const moleculeId = await this.instantiateWithPreset(
					sched.formula,
					sched.vars || {},
					sched.autonomyPreset,
				);
				triggered.push(moleculeId);
				this.recordHistory({
					kind: "schedule",
					ruleId: sched.id,
					formula: sched.formula,
					moleculeId,
					status: "triggered",
					detail: `Matched cron "${sched.cron}"`,
				});
			} catch (err) {
				logger.warn(`[TriggerManager] Schedule '${sched.id}' failed: ${String(err)}`);
				this.recordHistory({
					kind: "schedule",
					ruleId: sched.id,
					formula: sched.formula,
					status: "failed",
					detail: err instanceof Error ? err.message : String(err),
				});
			}
		}
		return triggered;
	}

	public async fireScheduleNow(scheduleId: string): Promise<{ moleculeId: string; formula: string }> {
		const sched = this.config?.schedules.find((s) => s.id === scheduleId);
		if (!sched) {
			throw new Error(`Schedule trigger not found: ${scheduleId}`);
		}
		const moleculeId = await this.instantiateWithPreset(
			sched.formula,
			sched.vars || {},
			sched.autonomyPreset,
		);
		this.recordHistory({
			kind: "schedule",
			ruleId: sched.id,
			formula: sched.formula,
			moleculeId,
			status: "triggered",
			detail: "Manual run",
		});
		return { moleculeId, formula: sched.formula };
	}

	public async handleWebhook(opts: {
		source: "github" | "generic";
		event: string;
		rawBody: string;
		payload: Record<string, any>;
		signatureHeader: string | null;
	}): Promise<{
		ok: boolean;
		matched: number;
		triggered: Array<{ ruleId: string; formula: string; moleculeId: string }>;
		error?: string;
	}> {
		if (!this.config?.enabled) {
			return { ok: false, matched: 0, triggered: [], error: "Triggers are disabled in config" };
		}
		if (this.config.webhookSecret) {
			const valid = verifyWebhookSignature(
				opts.rawBody,
				this.config.webhookSecret,
				opts.signatureHeader,
			);
			if (!valid) {
				return { ok: false, matched: 0, triggered: [], error: "Invalid webhook signature" };
			}
		}

		const labels = extractLabels(opts.payload);
		const matchingRules = this.config.webhooks.filter((rule) => {
			if (!rule.enabled) return false;
			if (rule.source !== opts.source) return false;
			if (rule.event !== "*" && rule.event !== opts.event) return false;
			if (rule.label && !labels.includes(rule.label)) return false;
			return true;
		});

		const triggered: Array<{ ruleId: string; formula: string; moleculeId: string }> = [];
		for (const rule of matchingRules) {
			try {
				const vars = renderVarsTemplate(rule.varsTemplate, opts.payload);
				const moleculeId = await this.instantiateWithPreset(
					rule.formula,
					vars,
					rule.autonomyPreset,
				);
				triggered.push({ ruleId: rule.id, formula: rule.formula, moleculeId });
				this.recordHistory({
					kind: "webhook",
					ruleId: rule.id,
					formula: rule.formula,
					moleculeId,
					status: "triggered",
					detail: `${opts.source}:${opts.event}${rule.label ? ` [${rule.label}]` : ""}`,
				});
			} catch (err) {
				logger.warn(`[TriggerManager] Webhook rule '${rule.id}' failed: ${String(err)}`);
				this.recordHistory({
					kind: "webhook",
					ruleId: rule.id,
					formula: rule.formula,
					status: "failed",
					detail: err instanceof Error ? err.message : String(err),
				});
			}
		}

		return { ok: true, matched: matchingRules.length, triggered };
	}
}
