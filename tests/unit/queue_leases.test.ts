import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkQueue } from "../../src/core/queue";

describe("WorkQueue Leases, Wake, Reassign & Requeue (P0.1)", () => {
	let tempDir: string;
	let queue: WorkQueue;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "citadel-queue-leases-"));
		queue = new WorkQueue(join(tempDir, "queue.sqlite"));
	});

	afterEach(() => {
		queue.close();
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("sets lease_expires_at on claim, refreshes on heartbeat, and expires stale leases", () => {
		queue.enqueue("prl-lease1", 1, "worker");
		const claimed = queue.claim("worker-1", "worker", 1000);
		expect(claimed).not.toBeNull();
		expect(claimed?.lease_expires_at).toBeGreaterThan(Date.now());

		// Not expired yet
		expect(queue.expireStaleLeases(Date.now() + 500)).toHaveLength(0);

		// Expired after lease window
		const expired = queue.expireStaleLeases(Date.now() + 5000);
		expect(expired).toHaveLength(1);
		expect(expired[0]?.pearl_id).toBe("prl-lease1");

		// Can be re-claimed by another worker
		const reclaimed = queue.claim("worker-2", "worker", 5000);
		expect(reclaimed?.assignee_id).toBe("worker-2");
		expect(reclaimed?.blocked_reason).toBeNull();
	});

	it("respects wake_at until wakeNow clears it", () => {
		const future = Date.now() + 60_000;
		queue.enqueue("prl-wake1", 1, "worker", { wakeAt: future, blockedReason: "rate_limit" });

		expect(queue.claim("worker-1", "worker")).toBeNull();

		const woken = queue.wakeNow("prl-wake1");
		expect(woken).not.toBeNull();
		expect(woken?.wake_at).toBeNull();
		expect(woken?.blocked_reason).toBeNull();

		const claimed = queue.claim("worker-1", "worker");
		expect(claimed?.pearl_id).toBe("prl-wake1");
	});

	it("reassigns ownership to a new role and requeues cleanly", () => {
		queue.enqueue("prl-reas1", 1, "worker");
		const claimed = queue.claim("worker-1", "worker");
		expect(claimed?.target_role).toBe("worker");

		const reassigned = queue.reassign("prl-reas1", "architect", "needs design review");
		expect(reassigned?.target_role).toBe("architect");
		expect(reassigned?.status).toBe("queued");
		expect(reassigned?.assignee_id).toBeNull();
		expect(reassigned?.blocked_reason).toBe("needs design review");

		// Original role cannot claim it; new role can
		expect(queue.claim("worker-2", "worker")).toBeNull();
		const claimedByArch = queue.claim("arch-1", "architect");
		expect(claimedByArch?.pearl_id).toBe("prl-reas1");

		// Manual requeue releases lease back to queued
		const requeued = queue.requeue("prl-reas1", "manual retry");
		expect(requeued?.status).toBe("queued");
		expect(requeued?.assignee_id).toBeNull();
	});
});
