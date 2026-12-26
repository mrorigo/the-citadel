import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrainIndex } from "../../src/core/brain";
import type { Pearl, PearlsClient } from "../../src/core/pearls";
import type { Conductor } from "../../src/services/conductor";
import {
	TriggerManager,
	matchesCron,
	verifyWebhookSignature,
} from "../../src/services/trigger-manager";
import type { WorkflowEngine } from "../../src/services/workflow-engine";

describe("O4: BrainIndex Lesson Candidates & Promotion", () => {
	let tempRoot: string;
	let brain: BrainIndex;

	beforeEach(() => {
		tempRoot = mkdtempSync(join(tmpdir(), "citadel-brain-lessons-"));
		brain = new BrainIndex(tempRoot);
	});

	afterEach(() => {
		brain.close();
		rmSync(tempRoot, { recursive: true, force: true });
	});

	test("keeps unpromoted lesson candidates out of prompt injection until promoted", () => {
		const lesson = brain.recordLessonCandidate({
			title: "Persist sliding window timestamps",
			pearlId: "prl-9b9bee",
			rejectionFeedback: "Rate limiter dropped timestamps across restarts.",
			resolutionNote: "Stored timestamps in SQLite table.",
			paths: ["src/rate_limiter/**"],
			tags: ["rate-limit", "sqlite"],
		});

		expect(lesson.kind).toBe("lessons");
		expect(lesson.status).toBe("candidate");
		expect(lesson.pearlId).toBe("prl-9b9bee");
		expect(lesson.raw).toContain("pearl_id: prl-9b9bee");
		expect(lesson.raw).toContain("status: candidate");
		expect(brain.listLessons()).toHaveLength(1);
		expect(brain.listEntries()).toHaveLength(0);
		expect(
			brain.resolveForTicket({ affectedPaths: ["src/rate_limiter/index.ts"] }),
		).toHaveLength(0);

		const promoted = brain.promoteLesson(lesson.slug, "concepts");
		expect(promoted).not.toBeNull();
		expect(promoted?.kind).toBe("concepts");
		expect(promoted?.status).toBe("promoted");
		expect(promoted?.pearlId).toBe("prl-9b9bee");
		expect(promoted?.promotedAt).toBeTruthy();
		expect(promoted?.raw).toContain("status: promoted");
		expect(brain.listLessons()).toHaveLength(0);
		expect(brain.listEntries()).toHaveLength(1);

		const resolved = brain.resolveForTicket({
			affectedPaths: ["src/rate_limiter/index.ts"],
		});
		expect(resolved).toHaveLength(1);
		expect(resolved[0]?.title).toContain("Persist sliding window timestamps");
	});

	test("dismisses lesson candidate cleanly", () => {
		const lesson = brain.recordLessonCandidate({
			title: "One-off typo",
			rejectionFeedback: "Typo in comment",
		});
		expect(brain.listLessons()).toHaveLength(1);
		expect(brain.dismissLesson(lesson.slug)).toBe(true);
		expect(brain.listLessons()).toHaveLength(0);
		expect(brain.dismissLesson(lesson.slug)).toBe(false);
	});
});

describe("O6: Cron Matcher, Webhook Signatures & TriggerManager", () => {
	test("matchesCron evaluates *, step, range, list, and exact values", () => {
		// 2026-12-26 is Saturday (day 6), 02:30 local
		const d = new Date(2026, 11, 26, 2, 30, 0);
		expect(matchesCron("30 2 * * *", d)).toBe(true);
		expect(matchesCron("*/15 * * * *", d)).toBe(true);
		expect(matchesCron("0,30 1-3 * * 6", d)).toBe(true);
		expect(matchesCron("15 2 * * *", d)).toBe(false);
		expect(matchesCron("30 2 * * 1-5", d)).toBe(false);
		expect(matchesCron("invalid", d)).toBe(false);
	});

	test("verifyWebhookSignature validates HMAC-SHA256 signatures", () => {
		const body = JSON.stringify({ action: "labeled" });
		const secret = "top-secret-key";
		const sig = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
		expect(verifyWebhookSignature(body, secret, sig)).toBe(true);
		expect(verifyWebhookSignature(body, secret, "sha256=deadbeef")).toBe(false);
		expect(verifyWebhookSignature(body, secret, null)).toBe(false);
	});

	test("TriggerManager matches webhooks, stamps autonomy_preset, and deduplicates cron ticks", async () => {
		const createdPearls = new Map<string, Pearl>();
		const instantiated: Array<{ formula: string; vars: Record<string, string> }> = [];
		let seq = 1;

		const mockWorkflowEngine = {
			async init() {},
			async instantiateFormula(formula: string, vars: Record<string, string>) {
				const id = `mol-${seq++}`;
				instantiated.push({ formula, vars });
				createdPearls.set(id, {
					id,
					title: `Mol ${formula}`,
					status: "open",
					priority: 2,
					context: {},
					created_at: new Date().toISOString(),
					updated_at: new Date().toISOString(),
				});
				return id;
			},
		} as unknown as WorkflowEngine;

		const mockPearls = {
			async getAll() {
				return Array.from(createdPearls.values());
			},
			async update(id: string, patch: any) {
				const cur = createdPearls.get(id)!;
				const next = { ...cur, ...patch, context: patch.context ?? cur.context };
				createdPearls.set(id, next);
				return next;
			},
		} as unknown as PearlsClient;

		const emitted: string[] = [];
		const mockConductor = {
			emitEvent(ev: string) {
				emitted.push(ev);
			},
		} as unknown as Conductor;

		const manager = new TriggerManager({
			workflowEngine: mockWorkflowEngine,
			pearls: mockPearls,
			conductor: mockConductor,
		});

		manager.configure({
			enabled: true,
			webhookSecret: "whsec_123",
			webhooks: [
				{
					id: "gh-bug",
					enabled: true,
					source: "github",
					event: "issues",
					label: "sisyphus",
					formula: "bugfix",
					autonomyPreset: "lights-out-safe",
					varsTemplate: {
						bug_slug: "issue-{{issue.number}}",
						symptoms: "{{issue.title}}: {{issue.body}}",
					},
				},
			],
			schedules: [
				{
					id: "nightly-audit",
					enabled: true,
					cron: "0 2 * * *",
					formula: "spike",
					autonomyPreset: "strict-review",
					vars: { topic: "nightly-deps" },
				},
			],
		});

		const payload = {
			issue: {
				number: 42,
				title: "Crash on empty token",
				body: "Throws TypeError",
				labels: [{ name: "sisyphus" }],
			},
		};
		const rawBody = JSON.stringify(payload);
		const validSig = `sha256=${createHmac("sha256", "whsec_123").update(rawBody).digest("hex")}`;

		// Bad signature rejected
		const badRes = await manager.handleWebhook({
			source: "github",
			event: "issues",
			rawBody,
			payload,
			signatureHeader: "sha256=0000",
		});
		expect(badRes.ok).toBe(false);

		// Valid signature triggers bugfix with vars & autonomy_preset
		const okRes = await manager.handleWebhook({
			source: "github",
			event: "issues",
			rawBody,
			payload,
			signatureHeader: validSig,
		});
		expect(okRes.ok).toBe(true);
		expect(okRes.triggered).toHaveLength(1);
		expect(instantiated[0]?.formula).toBe("bugfix");
		expect(instantiated[0]?.vars.bug_slug).toBe("issue-42");
		expect(createdPearls.get("mol-1")?.context?.autonomy_preset).toBe("lights-out-safe");

		// Cron tick fires once per minute and deduplicates repeat tick in same minute
		const twoAm = new Date(2026, 11, 26, 2, 0, 10);
		const firstTick = await manager.tickSchedules(twoAm);
		expect(firstTick).toHaveLength(1);
		const secondTick = await manager.tickSchedules(new Date(2026, 11, 26, 2, 0, 45));
		expect(secondTick).toHaveLength(0);

		// Manual run always triggers
		const manual = await manager.fireScheduleNow("nightly-audit");
		expect(manual.formula).toBe("spike");
		expect(manager.listHistory().length).toBe(3);
		expect(emitted.length).toBeGreaterThanOrEqual(3);

		manager.stop();
	});
});
