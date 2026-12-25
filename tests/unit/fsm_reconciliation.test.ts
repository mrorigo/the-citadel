import { describe, expect, it } from "bun:test";
import { WorkQueue } from "../../src/core/queue";
import { classifyPearlHealth, StuckWorkSweeper } from "../../src/services/stuck-sweeper";
import { DataPiper } from "../../src/services/piper";
import { RunnerHub } from "../../src/daemon/runner-hub";
import { ChatOpsManager } from "../../src/services/chatops/manager";
import { createRejectWorkTool } from "../../src/tools/evaluator";
import { DecisionRequestSchema, type Pearl } from "../../src/core/pearls";

describe("FSM Reconciliation Regressions", () => {
	it("B2/B8: reject_work strips verify label and emits schema-valid DecisionRequest on escalation", async () => {
		let capturedUpdate: any = null;
		const mockPearls = {
			get: async () => ({
				id: "prl-rej",
				title: "Fix bug",
				status: "verify",
				labels: ["verify", "backend"],
				context: { rejection_count: 2 },
			}),
			update: async (_id: string, patch: any) => {
				capturedUpdate = patch;
				return { id: "prl-rej", ...patch };
			},
		} as any;

		const rejectTool = createRejectWorkTool({ pearlId: "prl-rej" }, mockPearls) as any;
		const res = await rejectTool.execute(
			{ reason: "Tests failing", feedback: "Fix unit test" },
			{ pearlId: "prl-rej" },
		);

		expect(res.escalated).toBe(true);
		expect(capturedUpdate.status).toBe("needs_human");
		expect(capturedUpdate.labels).not.toContain("verify");
		expect(capturedUpdate.labels).toContain("rejected");
		const parsed = DecisionRequestSchema.safeParse(capturedUpdate.context.pending_decision);
		expect(parsed.success).toBe(true);
	});

	it("B4: StuckWorkSweeper never regresses verify pearls and cancels active tickets on escalation", async () => {
		const queue = new WorkQueue(":memory:");
		try {
			const verifyPearl: Pearl = {
				id: "p-verify",
				title: "Waiting gatekeeper",
				status: "verify",
				priority: 1,
				created_at: new Date().toISOString(),
				updated_at: new Date().toISOString(),
			};
			queue.enqueue("p-verify", 1, "gatekeeper");
			const claimed = queue.claim("gk-1", "gatekeeper");
			expect(claimed?.pearl_id).toBe("p-verify");

			expect(
				classifyPearlHealth(verifyPearl, claimed!, Date.now() + 600_000, 60_000),
			).toBe("healthy");

			// Escalation on in_progress pearl cancels stale ticket
			const stuckPearl: Pearl = {
				id: "p-stuck",
				title: "Stuck worker",
				status: "in_progress",
				priority: 1,
				context: { stale_recoveries: 1 },
				created_at: new Date().toISOString(),
				updated_at: new Date().toISOString(),
			};
			queue.enqueue("p-stuck", 1, "worker");
			const stuckClaimed = queue.claim("w-1", "worker")!;

			const mockPearls = {
				getAll: async () => [stuckPearl],
				update: async (_id: string, patch: any) => ({ ...stuckPearl, ...patch }),
				addComment: async () => {},
			} as any;

			const sweeper = new StuckWorkSweeper(mockPearls, queue, {
				staleHeartbeatMs: 1_000,
				maxStaleRecoveries: 1,
			});
			const out = await sweeper.sweep(stuckClaimed.started_at! + 60_000);
			expect(out.escalated).toEqual(["p-stuck"]);
			// Ticket should be cancelled (no active ticket remaining)
			expect(queue.getActiveTicket("p-stuck")).toBeNull();
		} finally {
			queue.close();
		}
	});

	it("B5: WorkQueue fencing prevents stale worker from completing or failing reclaimed ticket", () => {
		const queue = new WorkQueue(":memory:");
		try {
			queue.enqueue("p-fence", 1, "worker");
			const t1 = queue.claim("worker-A", "worker")!;
			expect(t1.assignee_id).toBe("worker-A");

			// Simulate lease expiry and reclaim by worker-B
			queue.expireStaleLeases(Date.now() + 10 * 60 * 1000);
			const t2 = queue.claim("worker-B", "worker")!;
			expect(t2.id).toBe(t1.id);
			expect(t2.assignee_id).toBe("worker-B");

			// Stale worker-A trying to fail should NOT affect worker-B's active ticket
			queue.fail(t1.id, false, 3, "worker-A");
			const active = queue.getActiveTicket("p-fence");
			expect(active?.status).toBe("processing");
			expect(active?.assignee_id).toBe("worker-B");

			// Stale worker-A trying to complete should throw
			expect(() => queue.complete(t1.id, { ok: true }, "worker-A")).toThrow();

			// Current owner worker-B succeeds
			queue.complete(t2.id, { ok: true }, "worker-B");
			expect(queue.getOutput("p-fence")).toEqual({ ok: true });
		} finally {
			queue.close();
		}
	});

	it("B6: DataPiper preserves original template instead of writing corrupted ... sentinel", async () => {
		let updatedContext: any = null;
		const mockPearls = {
			get: async () => ({
				id: "p-child",
				title: "Child",
				status: "open",
				blockers: [],
				context: { plan: "{{steps.plan.output.summary}}" },
			}),
			update: async (_id: string, patch: any) => {
				updatedContext = patch.context;
			},
		} as any;

		const piper = new DataPiper(mockPearls);
		const changed = await piper.pipeData("p-child");
		expect(changed).toBe(false);
		expect(updatedContext).toBeNull();
	});

	it("B10: RunnerHub supersede fails in-flight jobs on old socket before closing it", async () => {
		const hub = new RunnerHub({ tokensPath: `/tmp/citadel-test-tokens-${Date.now()}.json` });
		try {
			const tokenRec = { id: "tok-1", tokenHash: "hash", createdAt: new Date().toISOString() };
			const ws1Messages: string[] = [];
			const ws1 = {
				send: (d: string) => ws1Messages.push(d),
				close: () => {},
			};
			const ws2 = {
				send: () => {},
				close: () => {},
			};

			hub.handleSocketOpen(ws1, tokenRec);
			hub.handleSocketMessage(
				ws1,
				JSON.stringify({
					type: "runner:hello",
					runnerId: "r-1",
					name: "box-1",
					hostname: "box-1",
					os: "darwin",
					arch: "arm64",
					maxConcurrency: 2,
				}),
			);

			const jobPromise = hub.dispatchJob("r-1", {
				jobId: "job-1",
				pearlId: "p-1",
				role: "worker",
				runtime: "acp",
				prompt: "hi",
				baseBundleUrl: "http://localhost/b",
				deltaUploadUrl: "http://localhost/d",
			});

			// New socket connects with the same runnerId (supersedes ws1)
			hub.handleSocketOpen(ws2, tokenRec);
			hub.handleSocketMessage(
				ws2,
				JSON.stringify({
					type: "runner:hello",
					runnerId: "r-1",
					name: "box-1",
					hostname: "box-1",
					os: "darwin",
					arch: "arm64",
					maxConcurrency: 2,
				}),
			);

			await expect(jobPromise).rejects.toThrow(/superseded/i);
		} finally {
			hub.stop();
		}
	});

	it("ChatOpsManager.stop() clears registered adapters", () => {
		const mgr = new ChatOpsManager();
		mgr.configure({
			enabled: true,
			webhook: { enabled: true, url: "http://127.0.0.1:9999/unused" },
		});
		expect(mgr.getAdapterNames()).toEqual(["webhook"]);
		mgr.stop();
		expect(mgr.getAdapterNames()).toEqual([]);
	});
});
