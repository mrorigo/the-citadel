import { describe, expect, it } from "bun:test";
import {
	TelegramAdapter,
	buildSlackDecisionBlocks,
	signPayload,
	verifySignature,
} from "../../src/services/chatops/adapters";
import { ChatOpsManager } from "../../src/services/chatops/manager";
import { resolveInboundDecision } from "../../src/daemon/routes/chatops";

describe("ChatOps Adapters & Manager", () => {
	it("signs and verifies HMAC-SHA256 webhook payloads", () => {
		const secret = "top-secret-key";
		const body = JSON.stringify({ pearlId: "prl-1", optionId: "opt-a" });
		const sig = signPayload(secret, body);
		expect(verifySignature(secret, body, sig)).toBe(true);
		expect(verifySignature(secret, `${body} `, sig)).toBe(false);
		expect(verifySignature("wrong-secret", body, sig)).toBe(false);
		expect(verifySignature(secret, body, null)).toBe(false);
	});

	it("builds Slack Block Kit actions for decision options", () => {
		const blocks = buildSlackDecisionBlocks({
			pearlId: "prl-abc",
			title: "Deploy migration",
			question: "Proceed with zero-downtime migration?",
			options: [
				{ id: "yes", label: "Approve", recommended: true },
				{ id: "no", label: "Reject" },
			],
		}) as any[];
		expect(blocks).toHaveLength(2);
		expect(blocks[1].type).toBe("actions");
		expect(blocks[1].elements[0].style).toBe("primary");
		expect(JSON.parse(blocks[1].elements[0].value)).toEqual({
			pearlId: "prl-abc",
			optionId: "yes",
		});
	});

	it("enforces Telegram chatId allowlist and parses callback_query + /reply", async () => {
		const adapter = new TelegramAdapter("fake-token", "12345", false);
		const replies: any[] = [];
		const onReply = async (r: any) => {
			replies.push(r);
			return { ok: true };
		};

		// Unauthorized chat should be ignored
		await adapter.handleUpdate(
			{
				callback_query: {
					id: "cq-1",
					data: "dec:prl-1:approve",
					from: { username: "intruder" },
					message: { chat: { id: 99999 } },
				},
			},
			onReply,
		);
		expect(replies).toHaveLength(0);

		// Authorized callback_query
		await adapter.handleUpdate(
			{
				callback_query: {
					id: "cq-2",
					data: "dec:prl-1:approve",
					from: { username: "origo" },
					message: { chat: { id: 12345 } },
				},
			},
			onReply,
		);
		expect(replies).toHaveLength(1);
		expect(replies[0]).toMatchObject({
			pearlId: "prl-1",
			optionId: "approve",
			resolvedBy: "telegram:@origo",
			channel: "telegram",
		});

		// Authorized /reply command
		await adapter.handleUpdate(
			{
				message: {
					text: "/reply prl-2 Use bun:sqlite instead",
					from: { username: "origo" },
					chat: { id: 12345 },
				},
			},
			onReply,
		);
		expect(replies).toHaveLength(2);
		expect(replies[1]).toMatchObject({
			pearlId: "prl-2",
			freeText: "Use bun:sqlite instead",
			channel: "telegram",
		});
	});

	it("resolves pending decisions canonically and respects quiet mode", async () => {
		const mgr = new ChatOpsManager();
		mgr.configure({
			enabled: true,
			quietMode: true,
			uiBaseUrl: "http://localhost:5173",
			webhook: { enabled: true, url: "http://127.0.0.1:9999/unused" },
		});
		expect(mgr.getAdapterNames()).toEqual(["webhook"]);
		expect(mgr.buildDeepLink("prl-9")).toBe("http://localhost:5173/?pearl=prl-9");

		let updatedPearl: any = null;
		const comments: string[] = [];
		const events: string[] = [];
		const mockPearls = {
			get: async () => ({
				id: "prl-9",
				title: "Test",
				status: "needs_human",
				context: {
					pending_decision: { id: "d1", question: "Continue?", options: [] },
				},
			}),
			update: async (_id: string, patch: any) => {
				updatedPearl = patch;
				return { id: "prl-9", ...patch };
			},
			addComment: async (_id: string, text: string) => {
				comments.push(text);
			},
		} as any;
		const mockConductor = {
			emitEvent: (type: string) => events.push(type),
		} as any;

		const res = await resolveInboundDecision(mockPearls, mockConductor, {
			pearlId: "prl-9",
			optionId: "approve",
			resolvedBy: "telegram:@origo",
			channel: "telegram",
		});
		expect(res.ok).toBe(true);
		expect(updatedPearl.status).toBe("in_progress");
		expect(updatedPearl.context.pending_decision).toBeUndefined();
		expect(updatedPearl.context.decisions).toHaveLength(1);
		expect(comments[0]).toContain("telegram:@origo");
		expect(events).toEqual(["decision:resolved", "pearl:updated"]);
	});
});
