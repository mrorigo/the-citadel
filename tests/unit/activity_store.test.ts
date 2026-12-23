import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActivityStore, redactSecrets } from "../../src/core/activity-store";

describe("ActivityStore", () => {
	const dirs: string[] = [];

	afterEach(() => {
		for (const d of dirs.splice(0)) {
			rmSync(d, { recursive: true, force: true });
		}
	});

	function createStore(): ActivityStore {
		const dir = mkdtempSync(join(tmpdir(), "citadel-activity-"));
		dirs.push(dir);
		return new ActivityStore(join(dir, "activity.sqlite"));
	}

	it("redacts common secret tokens before persisting", () => {
		const raw =
			"Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secret.sig sk-proj-1234567890abcdef123456 token=supersecretvalue123";
		const clean = redactSecrets(raw);
		expect(clean).not.toContain("eyJhbGciOiJIUzI1NiJ9");
		expect(clean).not.toContain("sk-proj-1234567890abcdef123456");
		expect(clean).not.toContain("supersecretvalue123");
		expect(clean).toContain("[REDACTED]");
	});

	it("persists events and supports FTS5 search and kind filtering per pearl", () => {
		const store = createStore();
		store.append({
			pearlId: "prl-1",
			kind: "tool_call",
			role: "worker",
			toolName: "run_command",
			content: "Running bun test on rate limiter",
		});
		store.append({
			pearlId: "prl-1",
			kind: "text",
			role: "worker",
			content: "Bearer my-secret-jwt-token-value-1234567890",
		});
		store.append({
			pearlId: "prl-2",
			kind: "text",
			role: "worker",
			content: "Unrelated pearl rate limiter note",
		});

		const allP1 = store.list("prl-1");
		expect(allP1).toHaveLength(2);
		expect(allP1[1]?.content).toContain("Bearer [REDACTED]");

		const ftsP1 = store.list("prl-1", { q: "rate limiter" });
		expect(ftsP1).toHaveLength(1);
		expect(ftsP1[0]?.tool_name).toBe("run_command");

		const kindFiltered = store.list("prl-1", { kind: "text" });
		expect(kindFiltered).toHaveLength(1);
		expect(kindFiltered[0]?.kind).toBe("text");

		store.close();
	});

	it("coalesces consecutive text/thought chunks for the same ticket_id and keeps FTS updated", () => {
		const store = createStore();
		const now = Date.now();
		store.append({ pearlId: "prl-c", ticketId: "t-1", kind: "text", role: "worker", content: "Hello ", ts: now });
		store.append({ pearlId: "prl-c", ticketId: "t-1", kind: "text", role: "worker", content: "world!", ts: now + 50 });
		store.append({ pearlId: "prl-c", ticketId: "t-2", kind: "text", role: "gatekeeper", content: "Approved.", ts: now + 100 });

		const rows = store.list("prl-c");
		expect(rows).toHaveLength(2);
		expect(rows[0]?.ticket_id).toBe("t-1");
		expect(rows[0]?.content).toBe("Hello world!");
		expect(rows[1]?.ticket_id).toBe("t-2");

		const fts = store.list("prl-c", { q: "world" });
		expect(fts).toHaveLength(1);
		expect(fts[0]?.content).toBe("Hello world!");
		store.close();
	});
});
