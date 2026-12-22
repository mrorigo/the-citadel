import { EventEmitter } from "node:events";
import { EvaluatorAgent } from "../agents/evaluator";
import { getConfig } from "../config";
import { type CitadelConfig, isGatekeeperRole } from "../config/schema";
import { AgentStepLimitReachedError } from "../core/agent";
import { evaluatePermissionPolicy } from "../core/autonomy";
import { getFormulaRegistry } from "../core/formula";
import { getInstructionService } from "../core/instruction";
import { type PearlsClient, getPearls, type Pearl } from "../core/pearls";
import { Hook } from "../core/hooks";
import { logger } from "../core/logger";
import { WorkerPool } from "../core/pool";
import { getQueue, type WorkQueue } from "../core/queue";
import { RuntimeRegistry, type RuntimeMcpServerConfig, type RuntimeOverride } from "../runtimes";
import { getMCPService } from "./mcp";
import { getPiper } from "./piper";
import type { WorktreeManager } from "./worktree-manager";

export type ConductorEventType =
	| "conductor:status"
	| "project:switched"
	| "pearl:updated"
	| "ticket:queued"
	| "ticket:started"
	| "ticket:completed"
	| "ticket:failed"
	| "decision:requested"
	| "decision:resolved"
	| "runtime:update"
	| "worktree:provisioned"
	| "worktree:cleaned";

export interface ConductorEvent {
	type: ConductorEventType;
	timestamp: string;
	[key: string]: unknown;
}

export class Conductor extends EventEmitter {
	private isRunning = false;
	private routerTimer: Timer | null = null;
	private consecutiveFailures = 0;
	private config: CitadelConfig;

	// Pools
	private pools: Map<string, WorkerPool> = new Map();
	private gatekeeperPools: Map<string, WorkerPool> = new Map();
	private gatekeeperPool: WorkerPool;

	private pearls: PearlsClient;
	private queue: WorkQueue;
	private runtimes: RuntimeRegistry;
	private worktrees?: WorktreeManager;
	private selfMcpServer?: RuntimeMcpServerConfig;

	constructor(
		pearls?: PearlsClient,
		queue?: WorkQueue,
		config?: CitadelConfig,
		PoolClass: typeof WorkerPool = WorkerPool,
		runtimes?: RuntimeRegistry,
		worktrees?: WorktreeManager,
	) {
		super();
		this.pearls = pearls || getPearls();
		this.queue = queue || getQueue();
		this.config = config || getConfig();
		this.runtimes = runtimes || new RuntimeRegistry();
		this.worktrees = worktrees;

		// Debug parallel test issue
		// @ts-expect-error
		logger.info(`[Conductor] Queue DB: ${this.queue.db?.filename}`);
		logger.info(
			`[Conductor] Config: minWorkers=${this.config.agents.worker?.minWorkers ?? 1}`,
		);

		// Initialize Specialized Worker Pools
		// We create a worker pool for every non-gatekeeper agent role defined in the configuration
		const roles = Object.keys(this.config.agents).filter(
			(r) => !isGatekeeperRole(r, this.config.agents[r]),
		);
		for (const role of roles) {
			const pool = new PoolClass(
				role,
				(id: string) =>
					new Hook(
						id,
						role,
						async (ticket) => {
							logger.info(`[${role}] Processing ${ticket.pearl_id}`, {
								pearlId: ticket.pearl_id,
							});

							const pearl = await this.pearls.get(ticket.pearl_id).catch(() => null);
							if (!pearl) {
								logger.error(
									`[${role}] Failed to retrieve pearl ${ticket.pearl_id} for processing`,
									{ pearlId: ticket.pearl_id },
								);
								this.queue.fail(ticket.id, true);
								return;
							}

							// Ensure the pearl is in progress and assigned to this role
							const updatedPearl = await this.pearls.update(ticket.pearl_id, {
								status: "in_progress",
								assignee: role,
							});
							this.emitEvent("ticket:started", { ticketId: ticket.id, pearlId: ticket.pearl_id, role });
							this.emitEvent("pearl:updated", { pearlId: ticket.pearl_id, pearl: updatedPearl });

							logger.info(`[${role}] Instantiating agent for role: ${role}`, { pearlId: ticket.pearl_id });

							// Execute onPearlStart lifecycle hook
							if (this.config.hooks?.onPearlStart) {
								try {
									await this.config.hooks.onPearlStart(pearl);
								} catch (err) {
									logger.error(`[${role}] Error in onPearlStart hook:`, err);
								}
							}

							// Resolve isolated worktree path if formula/config requests worktree isolation
							let workspacePath = process.cwd();
							const formulaLabel = pearl.labels?.find((l) => l.startsWith("formula:"));
							const formulaName = formulaLabel?.split(":")[1];
							const formula = formulaName ? getFormulaRegistry().get(formulaName) : undefined;
							const needsWorktree =
								formula?.isolation === "worktree" || this.config.worktree?.enabled === true;

							if (needsWorktree && this.worktrees) {
								const moleculeId = pearl.parent || pearl.id;
								const wt = this.worktrees.provision(moleculeId, pearl.title, {
									setupCommand: this.config.worktree?.setupCommand,
								});
								workspacePath = wt.path;
								this.emitEvent("worktree:provisioned", {
									moleculeId,
									pearlId: ticket.pearl_id,
									path: wt.path,
									branch: wt.branch,
									port: wt.port,
								});
							}

							const runtimeOverride = pearl.context?.runtime_override as RuntimeOverride | undefined;
							const runtime = this.runtimes.resolve(role, this.config, this.pearls, runtimeOverride);
							const savedSession = this.queue.getSession(ticket.pearl_id);
							const mcpServers: RuntimeMcpServerConfig[] = Object.entries(
								this.config.mcpServers || {},
							).map(([name, srv]) => ({
								name,
								command: srv.command,
								args: srv.args,
								env: srv.env,
								url: srv.url,
								headers: srv.headers,
							}));

							if (
								this.selfMcpServer &&
								!mcpServers.some((s) => s.name === this.selfMcpServer?.name)
							) {
								mcpServers.push(this.selfMcpServer);
							}

							try {
								let prompt = `Process this task: ${pearl.title}`;

								const followUp = pearl.context?.follow_up_message;
								if (typeof followUp === "string" && followUp.trim().length > 0) {
									prompt = `# HUMAN FOLLOW-UP FEEDBACK\n${followUp.trim()}\n\n${prompt}`;
								}

								// Injection: Retry Reminder
								if (ticket.retry_count > 0) {
									prompt = `# RETRY ATTEMPT #${ticket.retry_count}\n\n${prompt}\n\n**IMPORTANT**: Your previous attempt for this task was interrupted (possibly due to step limits or unexpected exit). Please resume where you left off and ensure you use 'submit_work' once finished. Check the logs and current state to avoid repeating work.`;
								}

								// Compile layered instructions (AGENTS.md, role, Brain, formula, tags) for external runtimes (ACP / Docker sandbox)
								let systemInstructions: string | undefined;
								if (runtime.name !== "ai-sdk") {
									systemInstructions = await getInstructionService(this.pearls).buildPrompt(
										{
											role,
											pearlId: ticket.pearl_id,
											labels: pearl.labels,
											workspacePath,
											context: { ...(pearl.context || {}), pearl },
										},
										`You are a ${role}. Execute the request.`,
									);
								}

								const execResult = await runtime.execute({
									pearl,
									role,
									prompt,
									systemInstructions,
									workspacePath,
									resumeSessionId: savedSession?.session_id,
									model: runtimeOverride?.model,
									mcpServers,
									onUpdate: (update) => {
										this.emitEvent("runtime:update", {
											pearlId: ticket.pearl_id,
											ticketId: ticket.id,
											role,
											update,
										});
									},
									onPermissionRequest: async (permReq) =>
										evaluatePermissionPolicy(permReq, this.config.autonomy),
								});

								if (execResult.sessionId) {
									this.queue.saveSession(ticket.pearl_id, runtime.name, execResult.sessionId);
								}

								if (execResult.status === "failed") {
									throw new Error(execResult.error || `Runtime '${runtime.name}' failed`);
								}

								// Check if the pearl was actually transitioned by the agent
								const finalPearl = await this.pearls.get(ticket.pearl_id);

								if (execResult.status === "needs_human" || finalPearl.status === "needs_human") {
									logger.info(
										`[${role}] Worker paused for human decision on ${ticket.pearl_id}.`,
										{ pearlId: ticket.pearl_id },
									);
									this.emitEvent("decision:requested", {
										pearlId: ticket.pearl_id,
										pearl: finalPearl,
									});
									this.emitEvent("pearl:updated", {
										pearlId: ticket.pearl_id,
										pearl: finalPearl,
									});
									return execResult.output;
								}

								if (finalPearl.status === "in_progress") {
									// Agent exited without calling submit_work
									logger.warn(
										`[${role}] Agent exited without submitting work for ${ticket.pearl_id}. Force-throwing error to trigger queue retry.`,
										{ pearlId: ticket.pearl_id },
									);
									// Throwing here instead of completing ensures Hook calls queue.fail()
									throw new Error(`Agent finished execution but did not submit work (pearl remains 'in_progress').`);
								}
								this.emitEvent("ticket:completed", { ticketId: ticket.id, pearlId: ticket.pearl_id, role });
								this.emitEvent("pearl:updated", { pearlId: ticket.pearl_id, pearl: finalPearl });
								return execResult.output;
							} catch (error: any) {
								this.emitEvent("ticket:failed", {
									ticketId: ticket.id,
									pearlId: ticket.pearl_id,
									role,
									error: error instanceof Error ? error.message : String(error),
								});
								if (error instanceof AgentStepLimitReachedError) {
									logger.error(`[${role}] Agent hit step limit for ${ticket.pearl_id}. Failing for retry.`, error);
									// Rethrow to let Hook handle queue failure/retry
									throw error;
								}

								// Agent crashed - mark as failed
								logger.error(
									`[${role}] Agent failed for ${ticket.pearl_id}`,
									error,
								);
								const currentLabels = pearl?.labels || [];
								await this.pearls.update(ticket.pearl_id, {
									status: "open",
									labels: [...currentLabels, "failed", "agent-error"],
								});
								// Rethrow to ensure ticket is failed in queue
								throw error;
							}
						},
						this.queue,
						this.config.agents[role]?.maxRetries ?? 3,
					),
				this.config.agents[role]?.minWorkers ?? 1,
			);
			this.pools.set(role, pool);
		}

		// Initialize Gatekeeper / Verifier Pools
		const gatekeeperRoles = Object.keys(this.config.agents).filter((r) =>
			isGatekeeperRole(r, this.config.agents[r]),
		);
		if (!gatekeeperRoles.includes("gatekeeper")) {
			gatekeeperRoles.unshift("gatekeeper");
		}

		for (const gkRole of gatekeeperRoles) {
			const gkCfg = this.config.agents[gkRole];
			const gkPool = new PoolClass(
				gkRole,
				(id: string) =>
					new Hook(
						id,
						gkRole,
						async (ticket) => {
							logger.info(`[${gkRole}] Verifying ${ticket.pearl_id}`, {
								pearlId: ticket.pearl_id,
								role: gkRole,
							});
							const agent = new EvaluatorAgent(undefined, this.pearls, gkRole);
							const pearl = await this.pearls.get(ticket.pearl_id);

							const submittedWork = pearl.output || this.queue.getOutput(ticket.pearl_id);

							if (!submittedWork) {
								logger.warn(
									`[${gkRole}] No submitted work found for ${ticket.pearl_id} (retrieved 'null' from queue). Evaluator may reject.`,
									{ pearlId: ticket.pearl_id },
								);
							}

							// Execute onPearlStart lifecycle hook
							if (this.config.hooks?.onPearlStart) {
								try {
									await this.config.hooks.onPearlStart(pearl);
								} catch (err) {
									logger.error(`[${gkRole}] Error in onPearlStart hook:`, err);
								}
							}

							try {
								const verifyPrompt = [
									`# Verify submitted work: ${pearl.title}`,
									pearl.acceptance_test ? `\n## Acceptance Test\nYou MUST evaluate against this criterion:\n${pearl.acceptance_test}` : "",
									pearl.labels?.some((l) => l.startsWith("step:"))
										? `\n## Step Context\nThis is a "${pearl.labels.find((l) => l.startsWith("step:"))}" type task.`
										: "",
								].join("\n");

								await agent.run(verifyPrompt, {
									pearlId: ticket.pearl_id,
									pearl,
									submitted_work: submittedWork,
								});

								// Check if the pearl was actually transitioned by the agent
								const finalPearl = await this.pearls.get(ticket.pearl_id);

								if (finalPearl.status === "verify") {
									// Agent exited without calling approve_work or reject_work
									logger.warn(
										`[${gkRole}] Agent exited without decision for ${ticket.pearl_id}`,
										{ pearlId: ticket.pearl_id },
									);
									await this.pearls.update(ticket.pearl_id, {
										status: "verify",
										labels: [...(finalPearl.labels || []), "evaluator-incomplete"],
									});
									// Note: We keep it in 'verify' so it can be re-evaluated
								}
							} catch (error) {
								// Agent crashed - keep in verify for retry
								logger.error(
									`[${gkRole}] Agent failed for ${ticket.pearl_id}`,
									error,
								);
								await this.pearls.update(ticket.pearl_id, {
									status: "verify",
									labels: [...(pearl.labels || []), "evaluator-error"],
								});
							}
						},
						this.queue,
						gkCfg?.maxRetries ?? 3,
					),
				gkCfg?.minWorkers ?? 1,
			);
			this.gatekeeperPools.set(gkRole, gkPool);
		}
		this.gatekeeperPool = this.gatekeeperPools.get("gatekeeper")!;
	}

	async start() {
		if (this.isRunning) return;
		this.isRunning = true;
		logger.info("[Conductor] Starting...");

		// Initialize MCP
		await getMCPService().initialize();

		// Check environment sanity
		const healthy = await this.validateEnvironment();
		if (!healthy) {
			this.isRunning = false;
			await getMCPService().shutdown();
			return;
		}

		// Start Pools
		for (const pool of this.pools.values()) {
			pool.start();
		}
		for (const gkPool of this.gatekeeperPools.values()) {
			gkPool.start();
		}

		// Start Router Loop
		this.emitEvent("conductor:status", { running: true });
		this.routerLoop();
	}

	async stop() {
		this.isRunning = false;
		logger.info("[Conductor] Stopping...");

		for (const pool of this.pools.values()) {
			pool.stop();
		}
		for (const gkPool of this.gatekeeperPools.values()) {
			gkPool.stop();
		}

		if (this.routerTimer) {
			clearTimeout(this.routerTimer);
			this.routerTimer = null;
		}

		// Shutdown MCP
		await getMCPService().shutdown();
		this.emitEvent("conductor:status", { running: false });
	}

	public emitEvent(type: ConductorEventType, payload: Record<string, unknown> = {}): void {
		const event: ConductorEvent = {
			type,
			timestamp: new Date().toISOString(),
			...payload,
		};
		this.emit("event", event);
		this.emit(type, event);
	}

	public getStatus() {
		const pools: Record<string, { total: number; busy: number; idle: number }> = {};
		for (const [role, pool] of this.pools.entries()) {
			pools[role] = pool.status;
		}
		return {
			running: this.isRunning,
			consecutiveFailures: this.consecutiveFailures,
			pools,
			gatekeeper: this.gatekeeperPool.status,
		};
	}

	public getPearlsClient(): PearlsClient {
		return this.pearls;
	}

	public getQueueInstance(): WorkQueue {
		return this.queue;
	}

	public setSelfMcpUrl(url: string, token?: string): void {
		this.selfMcpServer = {
			name: "citadel",
			url,
			headers: token ? { Authorization: `Bearer ${token}` } : undefined,
		};
	}

	public getSelfMcpServer(): RuntimeMcpServerConfig | undefined {
		return this.selfMcpServer;
	}

	private async validateEnvironment(): Promise<boolean> {
		logger.info("[Conductor] Validating environment...");
		const healthy = await this.pearls.doctor();
		if (!healthy) {
			logger.error(
				'[Conductor] Environment check failed! "bd doctor" reports issues.',
			);
			logger.error(
				'[Conductor] Please run "bd doctor" and "bd sync" manually to fix data integrity issues.',
			);
			return false;
		}
		return true;
	}

	private async routerLoop() {
		if (!this.isRunning) return;

		let nextDelay = 5000; // Default 5s

		try {
			await this.cycleRouter();
			await this.scalePools();

			// Success! Reset failures
			this.consecutiveFailures = 0;
		} catch (error: unknown) {
			this.consecutiveFailures++;

			// Exponential backoff: 5s * 2^failures, max ~5m (300s)
			const backoff = Math.min(5000 * 2 ** this.consecutiveFailures, 300000);
			nextDelay = backoff;

			logger.error(
				`[Conductor] Cycle failed (attempt ${this.consecutiveFailures}). Backing off for ${Math.round(nextDelay / 1000)}s:`,
				error,
			);
		}

		if (this.isRunning) {
			this.routerTimer = setTimeout(() => this.routerLoop(), nextDelay);
		}
	}

	private async cycleRouter() {
		const pearlsClient = this.pearls;
		const queue = this.queue;

		// 0. Zombie Cleanup: Release tickets that haven't pulsed a heartbeat in 15m
		try {
			const released = queue.releaseStalled(15 * 60 * 1000);
			if (released > 0) {
				logger.info(`[Router] Released ${released} stalled/zombie tickets`);
			}
		} catch (e) {
			logger.error("[Router] Failed to release stalled tickets", e);
		}

		// 1. Fetch Candidates (Ready or Verify)
		// We fetch 'ready' (open pearls with all blockers closed) for workers
		// and 'verify' (for gatekeepers)

		// Strategy:
		// A. Get READY pearls (open + all blockers closed) -> Send to Worker
		const readyPearls = await pearlsClient.ready();

		if (!readyPearls) {
			logger.error("[Conductor] readyPearls is undefined!");
			return;
		}

		// --- Stuck Pearl Recovery ---
		// Detect pearls stuck in 'in_progress' with no active ticket and reset them
		const inProgressPearls = await pearlsClient.list("in_progress");
		for (const pearl of inProgressPearls) {
			const active = queue.getActiveTicket(pearl.id);
			if (!active) {
				// RACE CONDITION FIX: Apply grace period
				// If a ticket was COMPLETED within the last 5 seconds, don't reset yet.
				// This gives the worker time to update the pearl status via the CLI.
				const latest = queue.getLatestTicket(pearl.id);
				const GRACE_PERIOD_MS = 5000;

				if (
					latest &&
					latest.status === "completed" &&
					latest.completed_at &&
					Date.now() - latest.completed_at < GRACE_PERIOD_MS
				) {
					logger.debug(
						`[Router] Deferring reset of pearl ${pearl.id} (within 5s grace period of ticket completion)`,
						{ pearlId: pearl.id },
					);
					continue;
				}

				// HITL / Review Protection: NEVER auto-reset HITL, needs_human, or review tasks
				if (
					pearl.status === "needs_human" ||
					pearl.status === "review" ||
					pearl.labels?.includes("hitl") ||
					pearl.labels?.includes("escalation") ||
					pearl.labels?.includes("needs_human") ||
					pearl.labels?.includes("review")
				) {
					continue;
				}

				logger.warn(
					`[Router] Resetting stuck pearl ${pearl.id} (in_progress with no active ticket)`,
					{ pearlId: pearl.id },
				);
				await pearlsClient.update(pearl.id, {
					status: "open",
					labels: [
						...(pearl.labels || []).filter((l) => l !== "auto-recovered"),
						"auto-recovered",
					],
				});
			} else if (pearl.labels?.includes("agent-error") || pearl.labels?.includes("failed")) {
				// We have an active ticket, but the pearl is flagged with an error.
				// This usually means a previous run failed, but the current run is retrying.
				// WE DO NOTHING HERE. Let the active ticket finish or fail.
				logger.debug(`[Router] Skipping reset of failed pearl ${pearl.id} - active ticket exists.`, { pearlId: pearl.id });
			}
		}

		for (const pearl of readyPearls) {
			const active = queue.getActiveTicket(pearl.id);
			if (!active) {
				// Double-check: ensure pearl is STILL open
				const fresh = await pearlsClient.get(pearl.id);
				if (fresh.status !== "open") {
					logger.info(
						`[Router] Skipping ${pearl.id} (status changed to ${fresh.status})`,
						{ pearlId: pearl.id },
					);
					continue;
				}

				// Skip container/epic pearls - they are for organizational purposes only
				if (fresh.type === "epic") {
					// Check for Auto-Close
					if (this.config.agents.gatekeeper?.autoCloseEpics) {
						// 1. Get explicit blockers
						const blockers = fresh.blockers || [];

						// 2. Get implicit children (parent_child links) from the database
						// This is expensive but necessary because the CLI doesn't yet provide 'children' in the 'show' output
						const allPearls = await pearlsClient.getAll();
						const children = allPearls.filter(p => p.parent === pearl.id);
						const childrenIds = children.map(c => c.id);

						const combinedBlockers = [...new Set([...blockers, ...childrenIds])];

						if (combinedBlockers.length > 0) {
							const blockerPearls = await Promise.all(
								combinedBlockers.map((id) => pearlsClient.get(id).catch(() => null))
							);
							const validBlockers = blockerPearls.filter(b => b !== null) as Pearl[];

							const allDone = validBlockers.every((b) => b.status === "done");
							if (allDone && validBlockers.length > 0) {
								logger.info(
									`[Router] Auto-closing Epic ${pearl.id} (all blockers and children completed)`,
									{ pearlId: pearl.id }
								);
								await pearlsClient.update(pearl.id, {
									status: "done",
									acceptance_test: "Auto-closed: All subtasks and children completed.",
								});
								continue;
							}
						}
					}

					logger.info(`[Router] Skipping container/epic pearl ${pearl.id}`, {
						pearlId: pearl.id,
					});
					continue;
				}

				// ATOMICITY: specific check for pearls being cooked by WorkflowEngine
				if (fresh.labels?.includes("molecule:cooking")) {
					logger.debug(`[Router] Skipping cooking pearl ${pearl.id}`, {
						pearlId: pearl.id,
					});
					continue;
				}

				// Double check blockers
				if (fresh.blockers && fresh.blockers.length > 0) {
					const blockers = await Promise.all(
						fresh.blockers.map((id) => pearlsClient.get(id)),
					);
					const activeBlockers = blockers.filter((b) => b.status !== "done");

					if (activeBlockers.length > 0) {
						logger.warn(
							`[Router] Skipping ${pearl.id} - incorrectly marked ready (blocked by ${activeBlockers.map((b) => b.id).join(", ")})`,
							{ pearlId: pearl.id },
						);
						continue;
					}
				}

				// --- Recovery Logic ---
				// Recovery pearls should only execute if their dependency (the main task) failed.
				// If all blockers are done and none failed, we skip the recovery pearl.
				if (fresh.labels?.includes("recovery")) {
					const blockers = fresh.blockers || [];
					if (blockers.length > 0) {
						const blockerPearls = await Promise.all(
							blockers.map((id) => pearlsClient.get(id)),
						);
						const anyFailed = blockerPearls.some((b) =>
							b.labels?.includes("failed"),
						);
						const allDone = blockerPearls.every((b) => b.status === "done");

						if (allDone && !anyFailed) {
							logger.info(
								`[Router] Skipping recovery pearl ${pearl.id} (all dependencies succeeded)`,
								{ pearlId: pearl.id },
							);
							await pearlsClient.update(pearl.id, {
								status: "done",
								acceptance_test:
									"Skipped: All dependencies succeeded without failure.",
							});
							continue;
						}
					}
				}

				// --- HITL Protection ---
				if (
					fresh.labels?.includes("hitl") ||
					fresh.labels?.includes("escalation") ||
					fresh.labels?.includes("needs_human")
				) {
					logger.info(`[Router] Skipping HITL/Escalation pearl ${pearl.id} (awaiting human action)`, {
						pearlId: pearl.id,
					});
					continue;
				}

				// --- Data Piping ---
				// Try to resolve dynamic context dependencies
				// If context still has unresolved references, we wait.
				const piped = await getPiper().pipeData(pearl.id);
				if (piped) {
					logger.info(`[Router] Piped data for ${pearl.id}`);
				}

				// Re-fetch to check context state
				const currentPearl = await pearlsClient.get(pearl.id);
				if (currentPearl.context) {
					const ctxString = JSON.stringify(currentPearl.context);
					if (ctxString.includes("{{steps.")) {
						logger.info(
							`[Router] Skipping ${pearl.id} (waiting for dependency data)`,
							{ pearlId: pearl.id },
						);
						continue;
					}
				}

				// Final TOCTOU check before enqueuing
				const stillNoTicket = queue.getActiveTicket(pearl.id);
				if (stillNoTicket) {
					logger.debug(
						`[Router] Pearl ${pearl.id} already has ticket (race avoided)`,
						{ pearlId: pearl.id },
					);
					continue;
				}

				// Role-based routing
				let targetRole = currentPearl.assignee || (currentPearl.context?.role as string) || (currentPearl.metadata?.role as string) || "worker";

				// Fail-safe: Fallback to 'worker' if role doesn't exist in config
				if (!this.config.agents[targetRole as keyof typeof this.config.agents]) {
					logger.warn(`[Router] Role '${targetRole}' not found in config. Falling back to 'worker' for ${pearl.id}`);
					targetRole = "worker";
				}

				logger.info(`[Router] Routing pearl ${pearl.id} to ${targetRole}`, {
					pearlId: pearl.id,
					targetRole,
				});

				// Deterministic routing: open -> specific role pool
				this.queue.enqueue(pearl.id, currentPearl.priority, targetRole);
				this.emitEvent("ticket:queued", {
					pearlId: pearl.id,
					priority: currentPearl.priority,
					targetRole,
				});
			}
		}

		// B. Get VERIFY pearls -> Send to Gatekeeper
		const verifyPearls = await pearlsClient.list("verify");
		for (const pearl of verifyPearls) {
			const active = queue.getActiveTicket(pearl.id);
			if (!active) {
				const fresh = await pearlsClient.get(pearl.id);
				if (fresh.status !== "verify") {
					continue;
				}

				// Final TOCTOU check before enqueuing
				const stillNoTicket = queue.getActiveTicket(pearl.id);
				if (stillNoTicket) {
					logger.debug(
						`[Router] Pearl ${pearl.id} already has ticket (race avoided)`,
						{ pearlId: pearl.id }
					);
					continue;
				}

		let targetVerifier =
					(fresh.context?.verifier as string) ||
					(fresh.metadata?.verifier as string) ||
					"gatekeeper";
				if (!this.gatekeeperPools.has(targetVerifier)) {
					logger.warn(
						`[Router] Verifier '${targetVerifier}' not found in gatekeeper pools. Falling back to 'gatekeeper' for ${pearl.id}`,
					);
					targetVerifier = "gatekeeper";
				}

				logger.info(`[Router] Routing pearl ${pearl.id} to ${targetVerifier}`, {
					pearlId: pearl.id,
					targetRole: targetVerifier,
				});

				// Deterministic routing: verify -> gatekeeper (or specialized verifier)
				queue.enqueue(pearl.id, fresh.priority, targetVerifier);
				this.emitEvent("ticket:queued", {
					pearlId: pearl.id,
					priority: fresh.priority,
					targetRole: targetVerifier,
				});
			} else {
				// CLEANUP: Check for Zombie Worker Ticket
				// If pearl is 'verify' but active ticket is a worker role (not a gatekeeper), the worker is effectively done/stuck.
				if (!this.gatekeeperPools.has(active.target_role) && active.status !== "completed") {
					logger.warn(
						`[Router] Found zombie worker ticket for verify pearl ${pearl.id}. Cleaning up.`,
						{ pearlId: pearl.id, ticketId: active.id },
					);

					// Force complete the ticket to allow gatekeeper assignment
					try {
						// @ts-expect-error - Accessing private DB for explicit cleanup
						this.queue.db.run(
							`UPDATE tickets SET status = 'completed', completed_at = ? WHERE id = ?`,
							[Date.now(), active.id],
						);
					} catch (e) {
						logger.error(
							`[Router] Failed to cleanup zombie ticket ${active.id}`,
							e,
						);
					}
					// Continue to next cycle to pick it up as free
				}
			}
		}
	}

	private async scalePools() {
		// Scale Workers per pool
		for (const [role, pool] of this.pools.entries()) {
			const roleCfg = this.config.agents[role];
			const pending = this.queue.getPendingCount(role);
			const loadFactor = roleCfg?.loadFactor ?? 1.0;
			const minWorkers = roleCfg?.minWorkers ?? 1;
			const maxWorkers = roleCfg?.maxWorkers ?? 5;
			let target = Math.ceil(pending * loadFactor);
			target = Math.max(minWorkers, Math.min(target, maxWorkers));
			await pool.resize(target);
		}

		// Scale Gatekeepers
		for (const [gkRole, gkPool] of this.gatekeeperPools.entries()) {
			const gkCfg = this.config.agents[gkRole];
			const gatekeeperPending = this.queue.getPendingCount(gkRole);
			let targetGatekeepers = Math.ceil(
				gatekeeperPending * (gkCfg?.loadFactor ?? 1.0),
			);
			targetGatekeepers = Math.max(
				gkCfg?.minWorkers ?? 1,
				Math.min(targetGatekeepers, gkCfg?.maxWorkers ?? 5),
			);
			await gkPool.resize(targetGatekeepers);
		}
	}
}
