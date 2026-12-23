import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "../../src/config/schema";
import { WorkQueue } from "../../src/core/queue";
import { Conductor } from "../../src/services/conductor";

describe("Conductor Runtime Telemetry", () => {
	it("tracks normalized runtime states and merges usage metrics", () => {
		const dir = mkdtempSync(join(tmpdir(), "citadel-telemetry-"));
		try {
			const queue = new WorkQueue(join(dir, "queue.sqlite"));
			const mockPearls = {
				list: async () => [],
				getAll: async () => [],
				get: async () => ({ id: "prl-1", title: "t", status: "open", priority: 2 }),
			} as any;
			const conductor = new Conductor(
				mockPearls,
				queue,
				ConfigSchema.parse({
					providers: {},
					agents: {
						worker: { provider: "openai", model: "gpt-4o" },
						gatekeeper: { provider: "openai", model: "gpt-4o" },
					},
					pearls: {},
				}),
			);
			const events: Array<{ type: string; telemetry?: any }> = [];
			conductor.on("event", (ev) => events.push(ev));

			conductor.updateTelemetry("prl-1", {
				state: "starting",
				role: "worker",
				runtime: "acp",
				model: "gpt-6-luna",
			});
			conductor.updateTelemetry("prl-1", {
				state: "working",
				lastTool: "edit_file",
				usage: { usedTokens: 12000, contextSize: 200000, costUsd: 0.04 },
			});
			conductor.updateTelemetry("prl-1", {
				state: "waiting_permission",
				lastTool: "run_command",
			});

			const snap = conductor.getTelemetry("prl-1");
			expect(snap?.state).toBe("waiting_permission");
			expect(snap?.runtime).toBe("acp");
			expect(snap?.model).toBe("gpt-6-luna");
			expect(snap?.lastTool).toBe("run_command");
			expect(snap?.usage?.usedTokens).toBe(12000);
			expect(snap?.usage?.contextSize).toBe(200000);
			expect(snap?.usage?.costUsd).toBe(0.04);
			expect(events.filter((e) => e.type === "runtime:state")).toHaveLength(3);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
