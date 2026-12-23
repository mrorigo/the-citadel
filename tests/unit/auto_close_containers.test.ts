import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "../../src/config/schema";
import { WorkQueue } from "../../src/core/queue";
import { Conductor } from "../../src/services/conductor";

describe("Auto-Close Molecule Epics & Goals", () => {
	function makeFixture(autoCloseEpics?: boolean) {
		const dir = mkdtempSync(join(tmpdir(), "citadel-autoclose-"));
		const queue = new WorkQueue(join(dir, "queue.sqlite"));
		const store = new Map<string, any>([
			["goal-1", { id: "goal-1", title: "Ship v1", type: "goal", status: "open", labels: ["goal"] }],
			["epic-1", { id: "epic-1", title: "Feature mol", type: "epic", parent: "goal-1", status: "open" }],
			["step-1", { id: "step-1", title: "Step 1", parent: "epic-1", status: "done" }],
			["step-2", { id: "step-2", title: "Step 2", parent: "epic-1", status: "done" }],
		]);
		const mockPearls = {
			getAll: async () => Array.from(store.values()),
			get: async (id: string) => store.get(id),
			update: async (id: string, patch: any) => {
				const next = { ...store.get(id), ...patch };
				store.set(id, next);
				return next;
			},
		} as any;
		const cfg = ConfigSchema.parse({
			providers: {},
			agents: {
				worker: { provider: "openai", model: "gpt-4o" },
				gatekeeper: { provider: "openai", model: "gpt-4o", autoCloseEpics },
			},
			pearls: {},
		});
		const conductor = new Conductor(mockPearls, queue, cfg);
		return { dir, store, conductor };
	}

	it("auto-closes molecule epic and cascades to parent goal by default", async () => {
		const { dir, store, conductor } = makeFixture(undefined);
		try {
			const closed = await conductor.tryAutoCloseContainer(store.get("epic-1"));
			expect(closed).toBe(true);
			expect(store.get("epic-1").status).toBe("done");
			expect(store.get("goal-1").status).toBe("done");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("respects autoCloseEpics: false opt-out", async () => {
		const { dir, store, conductor } = makeFixture(false);
		try {
			const closed = await conductor.tryAutoCloseContainer(store.get("epic-1"));
			expect(closed).toBe(false);
			expect(store.get("epic-1").status).toBe("open");
			expect(store.get("goal-1").status).toBe("open");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
