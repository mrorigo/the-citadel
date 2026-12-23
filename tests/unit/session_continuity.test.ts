import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkQueue } from "../../src/core/queue";

describe("WorkQueue Session Continuity (P0.3)", () => {
	let tempDir: string;
	let queue: WorkQueue;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "citadel-session-cont-"));
		queue = new WorkQueue(join(tempDir, "queue.sqlite"));
	});

	afterEach(() => {
		queue.close();
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("saves, retrieves, and clears runtime sessions without deleting tickets", () => {
		queue.enqueue("prl-sess1", 1, "worker");
		queue.saveSession("prl-sess1", "acp", "sess_abc123");

		const saved = queue.getSession("prl-sess1");
		expect(saved).not.toBeNull();
		expect(saved?.runtime).toBe("acp");
		expect(saved?.session_id).toBe("sess_abc123");

		expect(queue.clearSession("prl-sess1")).toBe(true);
		expect(queue.getSession("prl-sess1")).toBeNull();
		expect(queue.clearSession("prl-sess1")).toBe(false);

		// Ticket remains intact
		expect(queue.getLatestTicket("prl-sess1")).not.toBeNull();
	});
});
