import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pearl, PearlsClient } from "../../src/core/pearls";
import { WorkQueue } from "../../src/core/queue";
import { StuckWorkSweeper, classifyPearlHealth } from "../../src/services/stuck-sweeper";

function makePearl(overrides: Partial<Pearl> = {}): Pearl {
	return {
		id: "prl-sw01",
		title: "Test task",
		status: "in_progress",
		priority: 1,
		labels: [],
		created_at: new Date().toISOString(),
		updated_at: new Date().toISOString(),
		...overrides,
	};
}

describe("StuckWorkSweeper (P0.2)", () => {
	let tempDir: string;
	let queue: WorkQueue;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "citadel-stuck-sweeper-"));
		queue = new WorkQueue(join(tempDir, "queue.sqlite"));
	});

	afterEach(() => {
		queue.close();
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("does not flag waiting-decision or waiting-ci pearls as stuck", () => {
		const now = Date.now();
		const waitingDecision = makePearl({
			status: "needs_human",
			context: { pending_decision: { question: "Pick one" } },
		});
		const waitingCi = makePearl({
			status: "review",
			context: { pr_url: "https://github.com/org/repo/pull/1" },
		});

		expect(classifyPearlHealth(waitingDecision, undefined, now, 60_000)).toBe("waiting-decision");
		expect(classifyPearlHealth(waitingCi, undefined, now, 60_000)).toBe("waiting-ci");
	});

	it("auto-requeues a stale processing ticket once, then escalates to needs_human with a Decision Card", async () => {
		const pearlsMap = new Map<string, Pearl>();
		const comments: string[] = [];
		const events: string[] = [];

		pearlsMap.set("prl-stale", makePearl({ id: "prl-stale", status: "in_progress" }));

		const mockPearls = {
			getAll: async () => Array.from(pearlsMap.values()),
			update: async (id: string, patch: Partial<Pearl>) => {
				const next = { ...pearlsMap.get(id)!, ...patch };
				pearlsMap.set(id, next);
				return next;
			},
			addComment: async (_id: string, text: string) => {
				comments.push(text);
			},
		} as unknown as PearlsClient;

		queue.enqueue("prl-stale", 1, "worker");
		queue.claim("worker-1", "worker");

		const sweeper = new StuckWorkSweeper(mockPearls, queue, {
			staleHeartbeatMs: 1000,
			maxStaleRecoveries: 1,
			onEvent: (type) => events.push(type),
		});

		// First sweep after heartbeat is stale → auto-requeue
		const r1 = await sweeper.sweep(Date.now() + 5000);
		expect(r1.requeued).toEqual(["prl-stale"]);
		expect(r1.escalated).toEqual([]);
		expect(pearlsMap.get("prl-stale")?.status).toBe("open");
		expect(pearlsMap.get("prl-stale")?.context?.stale_recoveries).toBe(1);

		// Simulate it being claimed again and stalling a second time
		pearlsMap.set("prl-stale", { ...pearlsMap.get("prl-stale")!, status: "in_progress" });
		queue.claim("worker-2", "worker");

		// Second sweep → bounded escalation to needs_human with Decision Card
		const r2 = await sweeper.sweep(Date.now() + 10_000);
		expect(r2.requeued).toEqual([]);
		expect(r2.escalated).toEqual(["prl-stale"]);

		const escalatedPearl = pearlsMap.get("prl-stale")!;
		expect(escalatedPearl.status).toBe("needs_human");
		expect((escalatedPearl.context?.pending_decision as { source?: string })?.source).toBe(
			"stuck_sweeper",
		);
		expect(events).toContain("decision:requested");
		expect(comments.length).toBe(2);
	});
});
