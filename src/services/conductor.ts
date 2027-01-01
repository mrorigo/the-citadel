import { EventEmitter } from "node:events";
import { EvaluatorAgent } from "../agents/evaluator";
import { getConfig } from "../config";
import { type CitadelConfig, isGatekeeperRole } from "../config/schema";
import { AgentStepLimitReachedError } from "../core/agent";
import {
	evaluateBudgetFence,
	evaluatePermissionPolicy,
	resolveEffectiveAutonomyPolicy,
	type EffectiveAutonomyPolicy,
} from "../core/autonomy";
import { estimateUsageCostUsd } from "../core/cost-estimator";
import { requestHumanDecision } from "../tools/decision";
import { getFormulaRegistry } from "../core/formula";
import { InstructionService } from "../core/instruction";
import { type PearlsClient, getPearls, type Pearl } from "../core/pearls";
import { Hook } from "../core/hooks";
import { logger } from "../core/logger";
import { getCleanTreeSha } from "../core/proof-cache";
import { WorkerPool } from "../core/pool";
import {
	type ActiveRunEvidence,
	captureGitHead,
	computeGitDelta,
} from "../core/submission-evidence";
import { formatTriageGuidanceSection, type TriageHistoryEntry } from "../core/triage";
import { getQueue, type WorkQueue } from "../core/queue";
import { RuntimeRegistry, type RuntimeActivityState, type RuntimeMcpServerConfig, type RuntimeOverride, type RuntimeTelemetry, type RuntimeUpdateEvent } from "../runtimes";
import type { ActivityStore, UsageSummary } from "../core/activity-store";
import type { RunnerHub } from "../daemon/runner-hub";
import { getMCPService } from "./mcp";
import { DataPiper } from "./piper";
import { StuckWorkSweeper } from "./stuck-sweeper";
import type { WorktreeManager, LandSlotResult } from "./worktree-manager";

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
	| "runtime:state"
	| "worktree:provisioned"
	| "worktree:cleaned";

export interface ConductorEvent {
	type: ConductorEventType;
	timestamp: string;
	[key: string]: unknown;
}

const OPERATIONAL_DECISION_OPTIONS = new Set([
	"retry",
	"reset",
	"requeue",
	"abort",
	"send_back",
	"resume",
]);

export function formatHumanDecisionsSection(
	context?: Record<string, unknown> | null,
): string {
	if (!context) return "";
	const rawList = Array.isArray(context.decisions)
		? (context.decisions as Array<Record<string, unknown>>)
		: context.last_decision && typeof context.last_decision === "object"
			? [context.last_decision as Record<string, unknown>]
			: [];

	const meaningful = rawList.filter((d) => {
		const optionId = typeof d.option_id === "string" ? d.option_id.trim() : "";
		const freeText = typeof d.free_text === "string" ? d.free_text.trim() : "";
		if (!optionId && !freeText) return false;
		if (!freeText && OPERATIONAL_DECISION_OPTIONS.has(optionId)) return false;
		return true;
	});

	if (meaningful.length === 0) return "";

	const lines = meaningful.map((d, idx) => {
		const when = typeof d.resolved_at === "string" ? ` (${d.resolved_at.slice(0, 10)})` : "";
		const by = typeof d.resolved_by === "string" ? d.resolved_by : "human";
		const question = typeof d.question === "string" && d.question.trim() ? d.question.trim() : "";
		const optionId = typeof d.option_id === "string" ? d.option_id.trim() : "";
		const optionLabel = typeof d.option_label === "string" ? d.option_label.trim() : "";
		const freeText = typeof d.free_text === "string" ? d.free_text.trim() : "";
		const answer = freeText
			? freeText
			: optionLabel && optionLabel !== optionId
				? `${optionId} — ${optionLabel}`
				: optionId;
		return question
			? `${idx + 1}. **Q:** ${question}\n   **Decision (${by}${when}):** ${answer}`
			: `${idx + 1}. **Decision (${by}${when}):** ${answer}`;
	});

	return `## Human Decisions (Authoritative)\nThe human operator has explicitly made the following decisions on this ticket. **These decisions override any conflicting requirements in the original ticket description, repository contributor guidance, or prior Gatekeeper rejections.**\n\n${lines.join("\n")}`;
}

export function formatHumanFollowUpsSection(
	context?: Record<string, unknown> | null,
): string {
	if (!context) return "";
	const entries: string[] = [];
	const history = Array.isArray(context.follow_ups)
		? (context.follow_ups as Array<{ author?: string; message?: string; created_at?: string }>)
		: [];
	for (const item of history) {
		if (typeof item?.message === "string" && item.message.trim()) {
			const when = typeof item.created_at === "string" ? ` (${item.created_at.slice(0, 10)})` : "";
			const author = typeof item.author === "string" ? item.author : "human";
			entries.push(`- **${author}${when}:** ${item.message.trim()}`);
		}
	}
	const latest = typeof context.follow_up_message === "string" ? context.follow_up_message.trim() : "";
	if (latest && !entries.some((e) => e.includes(latest))) {
		entries.push(`- **human:** ${latest}`);
	}
	if (entries.length === 0) return "";
	return `## Human Follow-Up Guidance (Authoritative)\nThe human operator provided the following follow-up instructions or scope waivers on this ticket. **Honor these instructions even if they relax or override earlier acceptance criteria or prior rejections.**\n\n${entries.join("\n")}`;
}

const HIGH_CONTENTION_MANIFESTS = new Set([
	"cargo.toml",
	"cargo.lock",
	"package.json",
	"bun.lock",
	"bun.lockb",
	"pnpm-lock.yaml",
	"package-lock.json",
	"yarn.lock",
	"pyproject.toml",
	"uv.lock",
	"tsconfig.json",
]);

function normalizeAffectedPath(raw: string): string {
	return raw.trim().replace(/^\.\//, "").replace(/\/+$/, "");
}

function isHighContentionFile(path: string): boolean {
	const normalized = normalizeAffectedPath(path).toLowerCase();
	const base = normalized.split("/").pop() || normalized;
	return HIGH_CONTENTION_MANIFESTS.has(base);
}

function affectedPathsOverlap(a: string, b: string): boolean {
	const na = normalizeAffectedPath(a);
	const nb = normalizeAffectedPath(b);
	if (!na || !nb) return true;
	if (na === nb) return true;
	return na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`);
}

export function extractAffectedFiles(pearl: Pearl): string[] {
	const raw = pearl.context?.affected_files;
	if (!Array.isArray(raw)) return [];
	return raw
		.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
		.map(normalizeAffectedPath);
}

/**
 * Conservative disjoint-file check for parallel slot execution on the same Goal.
 * Tickets without declared `affected_files` or touching high-contention root manifests
 * are serialized to avoid blind merge conflicts.
 */
export function canRunInParallelWith(candidate: Pearl, activePearls: Pearl[]): boolean {
	if (activePearls.length === 0) return true;
	const candidateFiles = extractAffectedFiles(candidate);
	if (candidateFiles.length === 0) return false;
	if (candidateFiles.some(isHighContentionFile)) return false;

	for (const active of activePearls) {
		const activeFiles = extractAffectedFiles(active);
		if (activeFiles.length === 0) return false;
		if (activeFiles.some(isHighContentionFile)) return false;
		for (const cf of candidateFiles) {
			for (const af of activeFiles) {
				if (affectedPathsOverlap(cf, af)) return false;
			}
		}
	}
	return true;
}

export class Conductor extends EventEmitter {
	private isRunning = false;
	private routerGeneration = 0;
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
	private projectRoot: string;
	private selfMcpServer?: RuntimeMcpServerConfig;
	private stuckSweeper: StuckWorkSweeper;
	private instructionService: InstructionService;
	private dataPiper: DataPiper;
	private lastStuckSweepAt = 0;
	private telemetry = new Map<string, RuntimeTelemetry>();
	private runEvidence = new Map<string, ActiveRunEvidence>();
	private lastRunDelta = new Map<string, string>();
	private primaryWorktreeLocks = new Set<string>();
	private parallelSlotPearlIds = new Set<string>();
	private activeRunControllers = new Map<string, AbortController>();
	private decisionPausedRuns = new Set<string>();
	private completedTriageRuns = new Set<string>();
	private thrashWarnedTickets = new Set<string>();
	private activityStore?: ActivityStore;

	constructor(
		pearls?: PearlsClient,
		queue?: WorkQueue,
		config?: CitadelConfig,
		PoolClass: typeof WorkerPool = WorkerPool,
		runtimes?: RuntimeRegistry,
		worktrees?: WorktreeManager,
		projectRoot?: string,
	) {
		super();
		this.pearls = pearls || getPearls();
		this.queue = queue || getQueue();
		this.config = config || getConfig();
		this.runtimes = runtimes || new RuntimeRegistry();
		this.worktrees = worktrees;
		this.projectRoot = projectRoot || process.cwd();
		this.stuckSweeper = new StuckWorkSweeper(this.pearls, this.queue, {
			staleHeartbeatMs: (this.config.autonomy?.staleHeartbeatSeconds ?? 120) * 1000,
			maxStaleRecoveries: this.config.autonomy?.maxStaleRecoveries ?? 1,
			onEvent: (type, payload) => this.emitEvent(type, payload),
		});
		this.instructionService = new InstructionService(this.pearls);
		this.dataPiper = new DataPiper(this.pearls);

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

							// Ensure the pearl is in progress and assigned to this role (never overwrite worker assignee during read-only triage)
							const isClaimingTriage = pearl.context?.triage_pending === true;
							const updatedPearl = await this.pearls.update(ticket.pearl_id, {
								status: "in_progress",
								...(isClaimingTriage ? {} : { assignee: role }),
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
							let workspacePath = this.worktrees?.getRepoRoot() || process.cwd();
							const formulaLabel = pearl.labels?.find((l) => l.startsWith("formula:"));
							const formulaName = formulaLabel?.split(":")[1];
							const formula = formulaName ? getFormulaRegistry().get(formulaName) : undefined;
							const isPlanningLabel = (pearl.labels || []).some(
								(l) =>
									l === "tag:planning" ||
									l === "formula:prd_to_goal" ||
									l === "formula:prd_to_roadmap" ||
									l === "step:plan" ||
									l === "step:plan_phase" ||
									l === "step:verify_phase" ||
									l === "step:analyze_prd",
							);
							const isReadOnlyRoleEarly =
								this.config.agents[role]?.readOnly === true || isPlanningLabel;
							const explicitNoIsolation = formula?.isolation === "none";
							const worktreeMoleculeId =
								(typeof pearl.context?.worktree_molecule_id === "string" &&
									pearl.context.worktree_molecule_id) ||
								pearl.parent ||
								pearl.id;
							const existingSharedWt = this.worktrees?.get(worktreeMoleculeId);
							const needsWorktree =
								!explicitNoIsolation &&
								(formula?.isolation === "worktree" ||
									(this.config.worktree?.enabled === true && !isReadOnlyRoleEarly));

							let usingParallelSlot = false;
							if (
								this.worktrees &&
								!isReadOnlyRoleEarly &&
								(this.parallelSlotPearlIds.has(ticket.pearl_id) ||
									Boolean(this.worktrees.getTaskSlot(ticket.pearl_id)))
							) {
								const maxSlots = Math.min(
									this.config.worktree?.parallelSlots ?? 3,
									this.config.agents[role]?.maxWorkers ?? 3,
								);
								const slot = this.worktrees.acquireTaskSlot(
									worktreeMoleculeId,
									ticket.pearl_id,
									maxSlots,
								);
								if (slot) {
									workspacePath = slot.path;
									usingParallelSlot = true;
								}
							}

							if (!usingParallelSlot && existingSharedWt && existingSharedWt.status === "active") {
								// Reuse the shared Goal worktree (including for staggered step:plan_phase architects inspecting prior phases' code)
								workspacePath = existingSharedWt.path;
							} else if (!usingParallelSlot && needsWorktree && this.worktrees) {
								const wt = this.worktrees.provision(worktreeMoleculeId, pearl.title, {
									setupCommand: this.config.worktree?.setupCommand,
								});
								workspacePath = wt.path;
								this.emitEvent("worktree:provisioned", {
									moleculeId: worktreeMoleculeId,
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
								this.selfMcpServer?.url &&
								!mcpServers.some((s) => s.name === this.selfMcpServer?.name)
							) {
								const sep = this.selfMcpServer.url.includes("?") ? "&" : "?";
								mcpServers.push({
									...this.selfMcpServer,
									url: `${this.selfMcpServer.url}${sep}mode=worker`,
								});
							}

							try {
								const promptSections: string[] = [`# Task: ${pearl.title}`];
								if (pearl.description?.trim()) {
									promptSections.push(`## Description & Acceptance Criteria\n${pearl.description.trim()}`);
								}

								const affectedFiles = Array.isArray(pearl.context?.affected_files)
									? (pearl.context.affected_files as string[])
									: [];
								if (affectedFiles.length > 0) {
									promptSections.push(`## Target / Affected Files\n${affectedFiles.map((f) => `- \`${f}\``).join("\n")}`);
								}

								const requiredProofs = Array.isArray(pearl.context?.required_proofs)
									? (pearl.context.required_proofs as Array<{ label?: string; command?: string }>)
									: [];
								if (requiredProofs.length > 0) {
									promptSections.push(
										`## Required Proofs (Must Pass Before submit_work)\n${requiredProofs
											.map((p) => `- **${p.label || p.command}**: \`${p.command || p.label}\``)
											.join("\n")}`,
									);
								}

								let prompt = promptSections.join("\n\n");

								const lastRejection = pearl.context?.last_rejection_feedback;
								const rejectionHistory = Array.isArray(pearl.context?.rejection_history)
									? (pearl.context.rejection_history as string[])
									: [];
								if (typeof lastRejection === "string" && lastRejection.trim().length > 0) {
									const historyBlock =
										rejectionHistory.length > 1
											? `\n\nPrevious rejections:\n${rejectionHistory
													.slice(0, -1)
													.map((r, i) => `${i + 1}. ${r}`)
													.join("\n")}`
											: "";
									prompt = `# GATEKEEPER REJECTION FEEDBACK (FIX BEFORE RESUBMITTING)\nYour previous submission was rejected by the Gatekeeper for the following reason:\n\n> ${lastRejection.trim()}${historyBlock}\n\nAddress EVERY point above, run all required tests/proofs until green, commit your changes atomically, and call \`submit_work\`.\n\n${prompt}`;
								}

								const humanDecisionsSection = formatHumanDecisionsSection(pearl.context);
								if (humanDecisionsSection) {
									prompt = `${humanDecisionsSection}\n\n${prompt}`;
								}

								const isTriageTurn = pearl.context?.triage_pending === true;
								if (!isTriageTurn) {
									const triageGuidance = formatTriageGuidanceSection(pearl);
									if (triageGuidance) {
										prompt = `${triageGuidance.trim()}\n\n${prompt}`;
									}
								}

								const followUp = pearl.context?.follow_up_message;
								if (typeof followUp === "string" && followUp.trim().length > 0) {
									prompt = `# HUMAN FOLLOW-UP FEEDBACK\n${followUp.trim()}\n\n${prompt}`;
								}

								const handoverRecap = pearl.context?.handover_recap;
								if (typeof handoverRecap === "string" && handoverRecap.trim().length > 0) {
									prompt = `# SESSION HANDOVER RECAP\n${handoverRecap.trim()}\n\n${prompt}`;
								}

								// Injection: Retry Reminder
								if (ticket.retry_count > 0) {
									prompt = `# RETRY ATTEMPT #${ticket.retry_count}\n\n${prompt}\n\n**IMPORTANT**: Your previous attempt for this task was interrupted (possibly due to step limits or unexpected exit). Please resume where you left off. Check the logs and current state to avoid repeating work.`;
								}
								if (isTriageTurn) {
									const triageAttempt = Number(pearl.context?.triage_count || 1);
									const triageTrigger =
										pearl.context?.triage_trigger === "max_rejections"
											? "repeated Gatekeeper rejections"
											: "worker-reported blocker (fail_work)";
									const triageReason = String(
										pearl.context?.triage_reason || pearl.context?.last_failure_reason || "",
									);
									const rejHistory = Array.isArray(pearl.context?.rejection_history)
										? (pearl.context.rejection_history as string[])
										: [];
									const affectedFiles = Array.isArray(pearl.context?.affected_files)
										? (pearl.context.affected_files as string[])
										: [];
									prompt = [
										`# READ-ONLY ARCHITECT TRIAGE (ATTEMPT #${triageAttempt})`,
										`Ticket \`${ticket.pearl_id}\` ("${pearl.title}") was routed to you after **${triageTrigger}**.`,
										"",
										"## Constraints (Read-Only)",
										"- Do **NOT** edit source files or create Git commits. Your job is to inspect the worktree, diff, git log, and spec, diagnose the exact root cause, and call `resolve_triage`.",
										"- Be concise and factual. Inspect only the files needed to pinpoint the issue.",
										"",
										"## Ticket Details",
										`- **Title:** ${pearl.title}`,
										affectedFiles.length > 0 ? `- **affected_files:** ${affectedFiles.join(", ")}` : "",
										`- **Latest blocker / rejection:** ${triageReason || "(none recorded)"}`,
										rejHistory.length > 0
											? `- **Rejection history:**\n${rejHistory.map((r, i) => `  ${i + 1}. ${r}`).join("\n")}`
											: "",
										"",
										"## Original Ticket Description",
										pearl.description || "(no description)",
										"",
										"## Required Action — Call `resolve_triage`",
										`Call the Citadel MCP tool \`resolve_triage\` with \`pearlId: "${ticket.pearl_id}"\`:`,
										"1. **If this is a concrete, solvable technical deadlock** (e.g., cross-crate/module wiring bug, missing file in `affected_files`, wrong assumption in the worker's implementation):",
										'   - Call `resolve_triage` with `decision: "reopen_with_guidance"`, a concise `diagnosis`, concrete file-and-line `guidance` telling the worker exactly how to fix it, and optional `addAffectedFiles` if the fix legitimately requires touching additional files.',
										"2. **If this requires a human product/spec/risk decision** (e.g., spec contradiction, missing external resource/credential, ambiguous product requirement):",
										'   - Call `resolve_triage` with `decision: "escalate_human"`, a plain-language `diagnosis` for an out-of-the-loop operator, a clear `humanQuestion`, and tailored `humanOptions` (with one `recommended: true`).',
									]
										.filter(Boolean)
										.join("\n");
								} else if (runtime.name === "acp") {
									prompt += `\n\n## Citadel MCP Tools (ACP)\nCitadel's workflow tools are exposed via the \`citadel\` MCP server (e.g. \`submit_work\`, \`ask_decision\`, \`fail_work\`).\n- If a target file or test fixture listed in this ticket does not exist yet, **create it** — do NOT treat missing target files as a blocker.\n- If a build, typecheck, or test command fails, read the error, fix the code, and re-run until green. Do NOT call \`fail_work\` for fixable compile/test errors.\n- Do NOT call \`record_proof\` for command proofs — \`submit_work\` automatically runs and records required command proofs mechanically.\n- When your changes and tests are complete and committed, call \`submit_work\` with \`pearlId: "${ticket.pearl_id}"\` and a concise \`summary\`.`;
								}

								// Compile layered instructions (AGENTS.md, role, Brain, formula, tags) for external runtimes (ACP / Docker sandbox)
								let systemInstructions: string | undefined;
								if (runtime.name !== "ai-sdk") {
									systemInstructions = await this.instructionService.buildPrompt(
										{
											role,
											pearlId: ticket.pearl_id,
											labels: pearl.labels,
											workspacePath,
											projectRoot: this.projectRoot,
											context: { ...(pearl.context || {}), pearl },
										},
										`You are a ${role}. Execute the request.`,
									);
								}

								this.updateTelemetry(ticket.pearl_id, {
									state: "starting",
									role,
									runtime: runtime.name,
									model: runtimeOverride?.model || this.config.agents[role]?.model,
									effort: runtimeOverride?.effort || this.config.agents[role]?.effort,
								});
								const isPlanningStep = (pearl.labels || []).some(
									(l) =>
										l === "tag:planning" ||
										l === "formula:prd_to_goal" ||
										l === "formula:prd_to_roadmap" ||
										l === "step:plan" ||
										l === "step:plan_phase" ||
										l === "step:verify_phase" ||
										l === "step:analyze_prd",
								);
								const isReadOnlyRole =
									this.config.agents[role]?.readOnly === true || isPlanningStep || isTriageTurn;
								this.runEvidence.set(ticket.pearl_id, {
									pearlId: ticket.pearl_id,
									workspacePath,
									headBefore: captureGitHead(workspacePath),
									isReadOnly: isReadOnlyRole,
									toolCallsCount: 0,
									startedAt: Date.now(),
								});

								if (!usingParallelSlot) {
									this.primaryWorktreeLocks.add(worktreeMoleculeId);
								}
								this.decisionPausedRuns.delete(ticket.pearl_id);
								this.completedTriageRuns.delete(ticket.pearl_id);
								const MAX_ACP_CONTINUATIONS =
									runtime.name === "acp" ? (isTriageTurn ? 1 : 2) : 0;
								let currentPrompt = prompt;
								let currentResumeSessionId = savedSession?.session_id;
								let execResult!: Awaited<ReturnType<typeof runtime.execute>>;
								let finalPearl = pearl;

								for (let attempt = 0; attempt <= MAX_ACP_CONTINUATIONS; attempt++) {
									const runController = new AbortController();
									this.activeRunControllers.set(ticket.pearl_id, runController);
									try {
										execResult = await runtime.execute(
											{
												pearl,
												role,
												prompt: currentPrompt,
												systemInstructions: attempt === 0 ? systemInstructions : undefined,
												workspacePath,
												resumeSessionId: currentResumeSessionId,
												model: runtimeOverride?.model || this.config.agents[role]?.model,
												effort: runtimeOverride?.effort || this.config.agents[role]?.effort,
												mcpServers,
												onUpdate: (update) => {
													this.recordRuntimeUpdate(
														ticket.pearl_id,
														ticket.id,
														role,
														runtime.name,
														runtimeOverride?.model || this.config.agents[role]?.model,
														update,
														pearl.parent || pearl.id,
													);
												},
												onPermissionRequest: async (permReq) => {
													this.updateTelemetry(ticket.pearl_id, {
														state: "waiting_permission",
														role,
														runtime: runtime.name,
														lastTool: permReq.toolName || permReq.title,
													});
													const effective = this.getEffectivePolicy(
														typeof pearl.context?.autonomy_preset === "string"
															? pearl.context.autonomy_preset
															: undefined,
													);
													const res = await evaluatePermissionPolicy(permReq, effective.policy);
													this.updateTelemetry(ticket.pearl_id, {
														state: res.decision === "needs_human" ? "waiting_decision" : "working",
														role,
														runtime: runtime.name,
													});
													return res;
												},
											},
											runController.signal,
										);
									} finally {
										if (this.activeRunControllers.get(ticket.pearl_id) === runController) {
											this.activeRunControllers.delete(ticket.pearl_id);
										}
									}

									if (execResult.sessionId) {
										this.queue.saveSession(ticket.pearl_id, runtime.name, execResult.sessionId);
										currentResumeSessionId = execResult.sessionId;
									}
									const activeEv = this.runEvidence.get(ticket.pearl_id);
									if (activeEv) {
										this.lastRunDelta.set(
											ticket.pearl_id,
											computeGitDelta(activeEv.workspacePath, activeEv.headBefore),
										);
									}

									const pausedForDecision = this.decisionPausedRuns.delete(ticket.pearl_id);
									const completedTriage = this.completedTriageRuns.delete(ticket.pearl_id);
									if (completedTriage) {
										finalPearl = await this.pearls.get(ticket.pearl_id);
										this.updateTelemetry(ticket.pearl_id, {
											state: "idle",
											role,
											runtime: runtime.name,
										});
										this.emitEvent("ticket:completed", {
											ticketId: ticket.id,
											pearlId: ticket.pearl_id,
											role,
										});
										this.emitEvent("pearl:updated", {
											pearlId: ticket.pearl_id,
											pearl: finalPearl,
										});
										return execResult.output;
									}
									if (execResult.status === "failed" && !pausedForDecision) {
										this.updateTelemetry(ticket.pearl_id, {
											state: /rate.?limit|429|quota/i.test(execResult.error || "")
												? "rate_limited"
												: "idle",
											role,
											runtime: runtime.name,
										});
										throw new Error(execResult.error || `Runtime '${runtime.name}' failed`);
									}

									// Check if the pearl was actually transitioned by the agent
									finalPearl = await this.pearls.get(ticket.pearl_id);

									if (
										pausedForDecision ||
										execResult.status === "needs_human" ||
										finalPearl.status === "needs_human"
									) {
										this.updateTelemetry(ticket.pearl_id, {
											state: "waiting_decision",
											role,
											runtime: runtime.name,
										});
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

									if (finalPearl.status !== "in_progress") {
										break;
									}

									if (attempt < MAX_ACP_CONTINUATIONS) {
										logger.info(
											`[${role}] ACP ${isTriageTurn ? "triage" : "worker"} exited without calling ${isTriageTurn ? "resolve_triage" : "submit_work"} for ${ticket.pearl_id}; continuing (${attempt + 1}/${MAX_ACP_CONTINUATIONS}).`,
											{ pearlId: ticket.pearl_id },
										);
										currentPrompt = isTriageTurn
											? `You ended your read-only triage turn without calling \`resolve_triage\`. Call \`resolve_triage\` now with \`pearlId: "${ticket.pearl_id}"\`, \`decision\` ("reopen_with_guidance" or "escalate_human"), and a clear \`diagnosis\`.`
											: `You ended your turn without calling \`submit_work\`, so ticket \`${ticket.pearl_id}\` is still \`in_progress\`. Do NOT stop with partial work or excuses. Continue implementing ALL remaining requirements, edge cases, and fixture tests in this worktree right now, run all required proof commands until green, commit your changes, and call \`submit_work\` with \`pearlId: "${ticket.pearl_id}"\`. Only call \`ask_decision\` if there is a genuine product/architecture ambiguity.`;
									}
								}

								this.updateTelemetry(ticket.pearl_id, {
									state: "idle",
									role,
									runtime: runtime.name,
								});

								if (finalPearl.status === "in_progress") {
									// Clear saved session so the next retry starts with a fresh context instead of replaying an incomplete/defeated thread.
									this.queue.clearSession(ticket.pearl_id);
									if (isTriageTurn) {
										await this.fallbackEscalateFromTriage(
											finalPearl,
											"Architect Triage exited without calling resolve_triage.",
										);
										return execResult.output;
									}
									logger.warn(
										`[${role}] Agent exited without submitting work for ${ticket.pearl_id} after continuations. Clearing session and retrying.`,
										{ pearlId: ticket.pearl_id },
									);
									throw new Error(`Agent finished execution without calling submit_work (pearl remains 'in_progress').`);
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
								const maybeTriagePearl = await this.pearls.get(ticket.pearl_id).catch(() => pearl);
								if (maybeTriagePearl?.context?.triage_pending === true) {
									this.queue.clearSession(ticket.pearl_id);
									await this.fallbackEscalateFromTriage(
										maybeTriagePearl,
										`Architect Triage failed: ${error instanceof Error ? error.message : String(error)}`,
									);
									return "";
								}
								if (error instanceof AgentStepLimitReachedError) {
									logger.error(`[${role}] Agent hit step limit for ${ticket.pearl_id}. Failing for retry.`, error);
									// Rethrow to let Hook handle queue failure/retry
									throw error;
								}

								// Agent crashed - mark as failed only if still in_progress (avoid clobbering concurrent transitions)
								logger.error(
									`[${role}] Agent failed for ${ticket.pearl_id}`,
									error,
								);
								this.updateTelemetry(ticket.pearl_id, { state: "idle", role });
								const latest = await this.pearls.get(ticket.pearl_id).catch(() => pearl);
								if (latest?.status === "in_progress") {
									const currentLabels = Array.from(
										new Set([...(latest.labels || []), "failed", "agent-error"]),
									);
									await this.pearls.update(ticket.pearl_id, {
										status: "open",
										labels: currentLabels,
									});
								}
								// Rethrow to ensure ticket is failed in queue
								throw error;
							} finally {
								this.activeRunControllers.delete(ticket.pearl_id);
								this.decisionPausedRuns.delete(ticket.pearl_id);
								this.completedTriageRuns.delete(ticket.pearl_id);
								if (!usingParallelSlot) {
									this.primaryWorktreeLocks.delete(worktreeMoleculeId);
								}
							}
						},
						this.queue,
						this.config.agents[role]?.maxRetries ?? 3,
						(ticket, outcome) => {
							this.emitEvent(
								outcome === "completed" ? "ticket:completed" : "ticket:failed",
								{ ticketId: ticket.id, pearlId: ticket.pearl_id, role },
							);
						},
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
							this.emitEvent("ticket:started", {
								ticketId: ticket.id,
								pearlId: ticket.pearl_id,
								role: gkRole,
							});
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
								const humanDecisionsSection = formatHumanDecisionsSection(pearl.context);
								const humanFollowUpsSection = formatHumanFollowUpsSection(pearl.context);
								const verifyPrompt = [
									`# Verify submitted work: ${pearl.title}`,
									humanDecisionsSection ? `\n${humanDecisionsSection}` : "",
									humanFollowUpsSection ? `\n${humanFollowUpsSection}` : "",
									pearl.description ? `\n## Task Description\n${pearl.description}` : "",
									pearl.acceptance_test ? `\n## Acceptance Test\nYou MUST evaluate against this criterion:\n${pearl.acceptance_test}` : "",
									pearl.labels?.some((l) => l.startsWith("step:"))
										? `\n## Step Context\nThis is a "${pearl.labels.find((l) => l.startsWith("step:"))}" type task.`
										: "",
									submittedWork
										? `\n## Submitted Work\n${typeof submittedWork === "string" ? submittedWork : JSON.stringify(submittedWork, null, 2)}`
										: "",
								].filter(Boolean).join("\n");

								if (
									gkCfg?.runtime === "acp" ||
									gkCfg?.runtime === "docker-sandbox" ||
									gkCfg?.runtime === "remote"
								) {
									const runtime = this.runtimes.resolve(gkRole, this.config, this.pearls);
									const moleculeId =
										(typeof pearl.context?.worktree_molecule_id === "string" &&
											pearl.context.worktree_molecule_id) ||
										pearl.parent ||
										pearl.id;
									const slot = this.worktrees?.getTaskSlot(ticket.pearl_id);
									const wt = this.worktrees?.get(moleculeId);
									const workspacePath = slot
										? slot.path
										: wt && wt.status === "active"
											? wt.path
											: process.cwd();
									const mcpServers: RuntimeMcpServerConfig[] = [];
									if (this.selfMcpServer?.url) {
										const sep = this.selfMcpServer.url.includes("?") ? "&" : "?";
										mcpServers.push({
											...this.selfMcpServer,
											url: `${this.selfMcpServer.url}${sep}mode=gatekeeper`,
										});
									}

									const workerRole = pearl.assignee || (pearl.context?.role as string) || "worker";
									const isPlanningStep = (pearl.labels || []).some(
										(l) =>
											l === "tag:planning" ||
											l === "formula:prd_to_goal" ||
											l === "formula:prd_to_roadmap" ||
											l === "step:plan" ||
											l === "step:plan_phase" ||
											l === "step:verify_phase" ||
											l === "step:analyze_prd",
									);
									const isVerifyPhaseStep = (pearl.labels || []).includes("step:verify_phase");
									const isReadOnlyWorker =
										this.config.agents[workerRole]?.readOnly === true || isPlanningStep;
									const readOnlyNote = isVerifyPhaseStep
										? `\nNOTE: This is a read-only **Phase Integration Audit** (\`step:verify_phase\`). Do NOT require source-code edits or Git commits. **CRITICAL:** If the audit submits \`verdict: "remediate"\` with real, confirmed findings and concrete remediation tickets, you MUST call \`approve_work\` (Citadel will hold the Phase Gate open and surface those remediation tickets to the human operator). Do **NOT** call \`reject_work\` just because the phase has defects or needs remediation — only call \`reject_work\` if the audit report itself is broken (e.g. fabricated findings, invalid schema, or missing remediation tickets).`
										: isReadOnlyWorker
											? `\nNOTE: This is a read-only planning/analysis step (role "${workerRole}"). Do NOT require source-code edits, implementation files, Cargo.toml/package.json, or Git commits. The human operator will review and launch this plan before workers run, so do NOT reject over minor file-count nitpicks, ticket-count preferences, or boundary-style opinions. Only reject if the plan is structurally broken (e.g., scaffold-only punt, omits major in-scope sections of the phase/spec, has invalid/cyclic dependencies, or gives vague 1-sentence ticket descriptions).`
											: "";
									const runDelta = isReadOnlyWorker ? undefined : this.lastRunDelta.get(ticket.pearl_id);
									const deltaSection = runDelta
										? `\n\n## Mechanical Run Delta (Git — Latest Attempt Only)\nNOTE: This delta shows ONLY the latest worker attempt. If this is a retry, earlier commits on the worktree branch may already implement other parts of the ticket — inspect the actual worktree files and \`git log\` before judging completeness.\n${runDelta}`
										: "";
									const reqProofs = Array.isArray(pearl.context?.required_proofs)
										? (
												pearl.context.required_proofs as Array<{
													kind?: string;
													label: string;
													command?: string;
													required?: boolean;
												}>
											).filter((rp) => rp.required !== false && rp.label)
										: [];
									const recordedProofs = Array.isArray(pearl.context?.proofs)
										? (pearl.context.proofs as Array<{
												label?: string;
												status?: string;
												command?: string;
												recorded_by?: string;
												tree_sha?: string | null;
												cached?: boolean;
											}>)
										: [];
									const currentTreeSha = isReadOnlyWorker ? null : getCleanTreeSha(workspacePath);
									const isMechanicallyVerified = (rp: { label: string; command?: string }) => {
										const reqLabel = rp.label.trim().toLowerCase();
										const reqCmd = rp.command?.trim();
										return recordedProofs.some((p) => {
											if (p.recorded_by !== "citadel-mechanical" || p.status !== "pass") return false;
											if (currentTreeSha && p.tree_sha && p.tree_sha !== currentTreeSha) return false;
											if (p.label?.trim().toLowerCase() === reqLabel) return true;
											if (reqCmd && typeof p.command === "string" && p.command.trim().includes(reqCmd)) {
												return true;
											}
											return false;
										});
									};
									const verifiedProofs = reqProofs.filter(isMechanicallyVerified);
									const remainingProofs = reqProofs.filter((rp) => !isMechanicallyVerified(rp));
									const verifiedProofsSection =
										verifiedProofs.length > 0
											? `\n\n## Mechanically Verified Proofs (Already Passed by Citadel — Do NOT Re-Run)\nCitadel already executed and verified these commands on the current clean Git tree${currentTreeSha ? ` (\`${currentTreeSha.slice(0, 8)}\`)` : ""}. They are already recorded for \`approve_work\`. **Do NOT waste time re-running them** — focus your review on spec compliance, edge cases, and code quality:\n${verifiedProofs
													.map(
														(rp) =>
															`- [PASS] \`${rp.label}\`${rp.command ? ` (\`${rp.command}\`)` : ""}`,
													)
													.join("\n")}`
											: "";
									const requiredProofsSection =
										remainingProofs.length > 0
											? `\n\n## Remaining Required Proofs (Must Record Before approve_work)\nBefore calling \`approve_work\`, verify and record each remaining required proof with \`record_proof\` using its **exact** \`label\`:\n${remainingProofs
													.map(
														(rp) =>
															`- label: \`${rp.label}\` (kind: \`${rp.kind || "command"}\`${rp.command ? `, command: \`${rp.command}\`` : ""})`,
													)
													.join("\n")}`
											: "";
									const verifyActionLine = isReadOnlyWorker
										? "Verify the submitted plan/output against the specification (do NOT expect code commits or built artifacts)."
										: verifiedProofs.length > 0 && remainingProofs.length === 0
											? "All required command proofs were already mechanically verified by Citadel on this exact Git tree. Inspect the diff/code against the specification and edge cases (no need to re-run already-verified commands)."
											: "Verify the work in this workspace (run tests/typecheck if applicable).";
									const priorRejections = Number(pearl.context?.rejection_count || 0);
									const multiRejectionNote =
										!isReadOnlyWorker && priorRejections >= 2
											? `\n\n## Multi-Rejection Full-Contract Reminder\nThis ticket has already been rejected ${priorRejections} times. Do NOT audit only the latest rejection delta — re-verify ALL original acceptance criteria and ensure no earlier requirement was stubbed, bypassed with default values, or dropped.`
											: "";
									const acpVerifyPrompt = `${verifyPrompt}${readOnlyNote}${deltaSection}${multiRejectionNote}${verifiedProofsSection}${requiredProofsSection}\n\n## Gatekeeper Verification Instructions (ACP)\n${verifyActionLine}\nThen call Citadel's \`approve_work\` (or \`approve_ticket\`) MCP tool with \`pearlId: "${ticket.pearl_id}"\` and \`note\` if it passes, OR \`reject_work\` with \`pearlId: "${ticket.pearl_id}"\` and \`feedback\` if anything is missing or broken.`;

									const gkSystemInstructions = await this.instructionService.buildPrompt(
										{
											role: gkRole,
											pearlId: ticket.pearl_id,
											labels: pearl.labels,
											workspacePath,
											projectRoot: this.projectRoot,
											context: { ...(pearl.context || {}), pearl },
										},
										`You are ${gkRole}, an impartial verification gatekeeper.`,
									);

									this.updateTelemetry(ticket.pearl_id, {
										state: "starting",
										role: gkRole,
										runtime: runtime.name,
										model: gkCfg.model,
										effort: gkCfg.effort,
									});
									await runtime.execute({
										pearl,
										role: gkRole,
										prompt: acpVerifyPrompt,
										systemInstructions: gkSystemInstructions,
										workspacePath,
										model: gkCfg.model,
										effort: gkCfg.effort,
										mcpServers,
										onUpdate: (update) => {
											this.recordRuntimeUpdate(
												ticket.pearl_id,
												ticket.id,
												gkRole,
												runtime.name,
												gkCfg.model,
												update,
												pearl.parent || pearl.id,
											);
										},
									});
									this.updateTelemetry(ticket.pearl_id, {
										state: "idle",
										role: gkRole,
										runtime: runtime.name,
									});
								} else {
									const agent = new EvaluatorAgent(undefined, this.pearls, gkRole);
									await agent.run(verifyPrompt, {
										pearlId: ticket.pearl_id,
										pearl,
										submitted_work: submittedWork,
									});
								}

								// Check if the pearl was actually transitioned by the agent
								const finalPearl = await this.pearls.get(ticket.pearl_id);

								if (finalPearl.status === "verify") {
									logger.warn(
										`[${gkRole}] Agent exited without decision for ${ticket.pearl_id}`,
										{ pearlId: ticket.pearl_id },
									);
									await this.pearls.update(ticket.pearl_id, {
										status: "verify",
										labels: Array.from(new Set([...(finalPearl.labels || []), "evaluator-incomplete"])),
									});
									throw new Error(`Gatekeeper exited without calling approve_work or reject_work for ${ticket.pearl_id}`);
								}

								this.emitEvent("pearl:updated", {
									pearlId: ticket.pearl_id,
									pearl: finalPearl,
								});
							} catch (error) {
								logger.error(
									`[${gkRole}] Agent failed for ${ticket.pearl_id}`,
									error,
								);
								this.updateTelemetry(ticket.pearl_id, { state: "idle", role: gkRole });
								const latest = await this.pearls.get(ticket.pearl_id).catch(() => pearl);
								if (latest?.status === "verify") {
									await this.pearls.update(ticket.pearl_id, {
										status: "verify",
										labels: Array.from(new Set([...(latest.labels || []), "evaluator-error"])),
									});
								}
								// Rethrow so Hook marks the ticket failed with retry backoff instead of spinning every 5s
								throw error;
							}
						},
						this.queue,
						gkCfg?.maxRetries ?? 3,
						(ticket, outcome) => {
							this.emitEvent(
								outcome === "completed" ? "ticket:completed" : "ticket:failed",
								{ ticketId: ticket.id, pearlId: ticket.pearl_id, role: gkRole },
							);
						},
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
		this.consecutiveFailures = 0;
		const gen = ++this.routerGeneration;
		logger.info("[Conductor] Starting...");

		// Initialize MCP
		await getMCPService().initialize();
		if (!this.isRunning || this.routerGeneration !== gen) return;

		// Check environment sanity
		const healthy = await this.validateEnvironment();
		if (!this.isRunning || this.routerGeneration !== gen) return;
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
		void this.routerLoop(gen);
	}

	async stop() {
		if (!this.isRunning) return;
		this.isRunning = false;
		this.routerGeneration++;
		this.consecutiveFailures = 0;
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

	public setRunnerHub(runnerHub: RunnerHub, getDaemonUrl: () => string): void {
		this.runtimes.setRunnerHub(runnerHub, getDaemonUrl);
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

	private async routerLoop(gen: number) {
		if (!this.isRunning || this.routerGeneration !== gen) return;

		let nextDelay = 5000; // Default 5s

		try {
			const expired =
				typeof this.queue.expireStaleLeases === "function"
					? this.queue.expireStaleLeases()
					: [];
			for (const ticket of expired) {
				await this.pearls
					.addComment(
						ticket.pearl_id,
						`Queue lease expired (previous owner: ${ticket.assignee_id || ticket.target_role}); requeued automatically.`,
					)
					.catch(() => {});
				this.emitEvent("ticket:queued", {
					pearlId: ticket.pearl_id,
					role: ticket.target_role,
					reason: "lease_expired",
				});
			}
			await this.cycleRouter();
			if (Date.now() - this.lastStuckSweepAt >= 30_000) {
				this.lastStuckSweepAt = Date.now();
				await this.stuckSweeper.sweep().catch((err) => {
					logger.warn(`[Conductor] Stuck-work sweep error: ${String(err)}`);
				});
			}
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

		if (this.isRunning && this.routerGeneration === gen) {
			this.routerTimer = setTimeout(() => void this.routerLoop(gen), nextDelay);
		}
	}

	private async cycleRouter() {
		// 0. Zombie Cleanup: Release tickets that haven't pulsed a heartbeat in 15m
		try {
			const released = this.queue.releaseStalled(15 * 60 * 1000);
			if (released > 0) {
				logger.info(`[Router] Released ${released} stalled/zombie tickets`);
			}
		} catch (e) {
			logger.error("[Router] Failed to release stalled tickets", e);
		}

		const readyPearls = await this.pearls.ready();
		if (!readyPearls) {
			logger.error("[Conductor] readyPearls is undefined!");
			return;
		}

		await this.recoverStuckInProgressPearls();
		await this.routeReadyPearls(readyPearls);
		await this.routeVerifyPearls();
	}

	private async recoverStuckInProgressPearls() {
		const inProgressPearls = await this.pearls.list("in_progress");
		const GRACE_PERIOD_MS = 5000;

		for (const pearl of inProgressPearls) {
			const active = this.queue.getActiveTicket(pearl.id);
			if (active) {
				if (pearl.labels?.includes("agent-error") || pearl.labels?.includes("failed")) {
					logger.debug(
						`[Router] Skipping reset of failed pearl ${pearl.id} - active ticket exists.`,
						{ pearlId: pearl.id },
					);
				}
				continue;
			}

			const latest = this.queue.getLatestTicket(pearl.id);
			if (
				latest?.status === "completed" &&
				latest.completed_at &&
				Date.now() - latest.completed_at < GRACE_PERIOD_MS
			) {
				logger.debug(
					`[Router] Deferring reset of pearl ${pearl.id} (within 5s grace period of ticket completion)`,
					{ pearlId: pearl.id },
				);
				continue;
			}

			const protectedLabels = ["hitl", "escalation", "needs_human", "review"];
			if (
				pearl.status === "needs_human" ||
				pearl.status === "review" ||
				protectedLabels.some((l) => pearl.labels?.includes(l))
			) {
				continue;
			}

			logger.warn(
				`[Router] Resetting stuck pearl ${pearl.id} (in_progress with no active ticket)`,
				{ pearlId: pearl.id },
			);
			await this.pearls.update(pearl.id, {
				status: "open",
				labels: [
					...(pearl.labels || []).filter((l) => l !== "auto-recovered"),
					"auto-recovered",
				],
			});
		}
	}

	private isContainerPearl(pearl: Pearl): boolean {
		return (
			pearl.type === "epic" ||
			pearl.type === "goal" ||
			Boolean(pearl.labels?.includes("goal"))
		);
	}

	async tryAutoCloseContainer(fresh: Pearl): Promise<boolean> {
		if (this.config.agents.gatekeeper?.autoCloseEpics === false) return false;
		if (
			fresh.labels?.includes("phase:awaiting-expansion") ||
			fresh.labels?.includes("phase:awaiting-remediation")
		) {
			return false;
		}
		const blockers = fresh.blockers || [];
		const allPearls = await this.pearls.getAll();
		const childrenIds = allPearls.filter((p) => p.parent === fresh.id).map((c) => c.id);
		const combinedBlockers = [...new Set([...blockers, ...childrenIds])];
		if (combinedBlockers.length === 0) return false;

		const blockerPearls = await Promise.all(
			combinedBlockers.map((id) => this.pearls.get(id).catch(() => null)),
		);
		const validBlockers = blockerPearls.filter((b): b is Pearl => b !== null);
		if (validBlockers.length > 0 && validBlockers.every((b) => b.status === "done")) {
			const kind = fresh.type === "goal" || fresh.labels?.includes("goal") ? "Goal" : "Epic";
			logger.info(
				`[Router] Auto-closing ${kind} ${fresh.id} (all blockers and children completed)`,
				{ pearlId: fresh.id },
			);
			const updated = await this.pearls.update(fresh.id, {
				status: "done",
				acceptance_test: `Auto-closed: All subtasks and children completed.`,
			});
			this.emitEvent("pearl:updated", { pearlId: fresh.id, pearl: updated });
			try {
				await this.config.hooks?.onMoleculeDone?.(updated);
			} catch (err) {
				logger.warn(`[Router] onMoleculeDone hook failed for ${fresh.id}: ${String(err)}`);
			}
			if (fresh.parent) {
				const parent = await this.pearls.get(fresh.parent).catch(() => null);
				if (parent && parent.status !== "done" && this.isContainerPearl(parent)) {
					await this.tryAutoCloseContainer(parent);
				}
			}
			return true;
		}
		return false;
	}

	private async shouldSkipReadyPearl(fresh: Pearl): Promise<boolean> {
		if (this.isContainerPearl(fresh)) {
			if (!(await this.tryAutoCloseContainer(fresh))) {
				logger.info(`[Router] Skipping container pearl ${fresh.id}`, {
					pearlId: fresh.id,
				});
			}
			return true;
		}

		if (fresh.labels?.includes("molecule:cooking")) {
			logger.debug(`[Router] Skipping cooking pearl ${fresh.id}`, { pearlId: fresh.id });
			return true;
		}

		if (fresh.blockers && fresh.blockers.length > 0) {
			const blockers = await Promise.all(fresh.blockers.map((id) => this.pearls.get(id)));
			const activeBlockers = blockers.filter((b) => b.status !== "done");
			if (activeBlockers.length > 0) {
				logger.warn(
					`[Router] Skipping ${fresh.id} - incorrectly marked ready (blocked by ${activeBlockers.map((b) => b.id).join(", ")})`,
					{ pearlId: fresh.id },
				);
				return true;
			}
			if (fresh.labels?.includes("recovery")) {
				const anyFailed = blockers.some((b) => b.labels?.includes("failed"));
				if (!anyFailed) {
					logger.info(
						`[Router] Skipping recovery pearl ${fresh.id} (all dependencies succeeded)`,
						{ pearlId: fresh.id },
					);
					await this.pearls.update(fresh.id, {
						status: "done",
						acceptance_test: "Skipped: All dependencies succeeded without failure.",
					});
					return true;
				}
			}
		}

		if (["hitl", "escalation", "needs_human"].some((l) => fresh.labels?.includes(l))) {
			logger.info(
				`[Router] Skipping HITL/Escalation pearl ${fresh.id} (awaiting human action)`,
				{ pearlId: fresh.id },
			);
			return true;
		}

		return false;
	}

	public async landParallelWorktreeIfNeeded(pearlId: string): Promise<LandSlotResult> {
		if (!this.worktrees) {
			this.parallelSlotPearlIds.delete(pearlId);
			return { ok: true, mode: "direct" };
		}
		const res = await this.worktrees.landTaskSlot(pearlId);
		if (res.ok) {
			this.parallelSlotPearlIds.delete(pearlId);
		}
		return res;
	}

	public releaseParallelSlot(pearlId: string, deleteBranch = false): void {
		this.worktrees?.releaseTaskSlot(pearlId, { deleteBranch });
		this.parallelSlotPearlIds.delete(pearlId);
	}

	private async fallbackEscalateFromTriage(pearl: Pearl, errorNote: string): Promise<void> {
		const ctx = (pearl.context || {}) as Record<string, any>;
		const attempt = Number(ctx.triage_count || 1);
		const role = String(ctx.triage_role || "architect");
		const trigger = ctx.triage_trigger === "max_rejections" ? "max_rejections" : "worker_failed";
		const reason = String(ctx.triage_reason || ctx.last_failure_reason || errorNote);
		const prevHistory: TriageHistoryEntry[] = Array.isArray(ctx.triage_history)
			? [...(ctx.triage_history as TriageHistoryEntry[])]
			: [];
		prevHistory.push({
			attempt,
			trigger,
			role,
			decision: "fallback_escalate",
			diagnosis: errorNote,
			resolved_at: new Date().toISOString(),
		});
		const baseLabels = (pearl.labels || []).filter((l) => l !== "triage:active");
		const pendingDecision = {
			id: `dec-${Date.now().toString(36)}`,
			source: "architect_triage_fallback",
			question: `Ticket escalated to human review after Architect Triage could not complete (${errorNote}). Original blocker: ${reason}`,
			triage_diagnosis: errorNote,
			triage_attempt: attempt,
			allow_free_text: true,
			created_at: new Date().toISOString(),
			options: [
				{
					id: "retry",
					label: "Send back to worker with guidance",
					rationale: "Reopen the ticket for another attempt (or add custom instructions below)",
					recommended: true,
				},
				{
					id: "approve",
					label: "Accept current work and mark done",
					rationale: "Accept committed work as sufficient and unblock downstream tickets",
				},
				{
					id: "close_failed",
					label: "Close ticket as failed",
					rationale: "Mark ticket closed with the failed label",
				},
			],
		};
		const restoredAssignee =
			typeof ctx.triage_previous_assignee === "string" && ctx.triage_previous_assignee.trim()
				? ctx.triage_previous_assignee.trim()
				: "worker";
		const updated = await this.pearls.update(pearl.id, {
			status: "needs_human",
			assignee: restoredAssignee,
			labels: Array.from(new Set([...baseLabels, "triage:escalated", "hitl", "hitl:decision", "escalation"])),
			// @ts-expect-error remove_labels is supported by PearlsClient.update
			remove_labels: ["triage:active"],
			context: {
				...ctx,
				triage_pending: false,
				triage_history: prevHistory,
				pending_decision: pendingDecision,
			},
		});
		await this.pearls.addComment(
			pearl.id,
			`Architect Triage (${attempt}) fallback → escalated to human: ${errorNote}`,
		);
		this.emitEvent("decision:requested", { pearlId: pearl.id, decision: pendingDecision });
		this.emitEvent("pearl:updated", { pearlId: pearl.id, pearl: updated });
	}

	private resolveWorktreeKey(pearl: Pearl): string | null {
		if (typeof pearl.context?.worktree_molecule_id === "string" && pearl.context.worktree_molecule_id) {
			return pearl.context.worktree_molecule_id;
		}
		return pearl.parent || null;
	}

	private async routeReadyPearls(readyPearls: Pearl[]) {
		// Track active work per Goal worktree so disjoint leaf tickets can run concurrently
		// in warm worktree slots while overlapping or manifest-touching tickets stay serialized.
		const primaryBusy = new Set<string>(this.primaryWorktreeLocks);
		const activeByWorktree = new Map<string, Pearl[]>();
		const seenActiveIds = new Set<string>();

		const registerActive = (p: Pearl) => {
			if (seenActiveIds.has(p.id)) return;
			seenActiveIds.add(p.id);
			const key = this.resolveWorktreeKey(p);
			if (!key) return;
			const list = activeByWorktree.get(key) || [];
			list.push(p);
			activeByWorktree.set(key, list);
			const inSlot =
				this.parallelSlotPearlIds.has(p.id) || Boolean(this.worktrees?.getTaskSlot(p.id));
			if (!inSlot) {
				primaryBusy.add(key);
			}
		};

		const activeTickets = [
			...this.queue.getAllTickets("processing"),
			...this.queue.getAllTickets("queued"),
		];
		for (const active of activeTickets) {
			const p = await this.pearls.get(active.pearl_id).catch(() => null);
			if (p) registerActive(p);
		}
		// Also treat any pearl currently in_progress or awaiting Gatekeeper verification as holding its worktree
		const allPearls = await this.pearls.getAll().catch(() => [] as Pearl[]);
		for (const p of allPearls) {
			if (p.status !== "in_progress" && p.status !== "verify") continue;
			registerActive(p);
		}

		// Pre-fetch fresh open non-skipped candidates so we can detect 2+ disjoint waves on a Goal
		const eligibleCandidates: Pearl[] = [];
		for (const pearl of readyPearls) {
			if (this.queue.getActiveTicket(pearl.id)) continue;
			const fresh = await this.pearls.get(pearl.id);
			if (fresh.status !== "open") {
				logger.info(`[Router] Skipping ${pearl.id} (status changed to ${fresh.status})`, {
					pearlId: pearl.id,
				});
				continue;
			}
			if (await this.shouldSkipReadyPearl(fresh)) continue;
			eligibleCandidates.push(fresh);
		}

		for (const fresh of eligibleCandidates) {
			const pearl = fresh;
			const worktreeKey = this.resolveWorktreeKey(fresh);
			let plannedMode: "existing_slot" | "slot" | "primary" | null = null;
			if (worktreeKey) {
				const activeList = activeByWorktree.get(worktreeKey) || [];
				const goalWt = this.worktrees?.get(worktreeKey);
				const goalWtActive = Boolean(goalWt && goalWt.status === "active");
				const targetRoleGuess = fresh.assignee || "worker";
				const maxSlots = Math.min(
					this.config.worktree?.parallelSlots ?? 3,
					this.config.agents[targetRoleGuess]?.maxWorkers ?? 3,
				);
				const alreadyHasSlot =
					this.parallelSlotPearlIds.has(fresh.id) ||
					Boolean(this.worktrees?.getTaskSlot(fresh.id));

				if (alreadyHasSlot) {
					plannedMode = "existing_slot";
				} else if (activeList.length === 0) {
					// Fast path if alone; warm-slot wave if another disjoint peer is ready for the same Goal
					const hasDisjointReadyPeer =
						maxSlots > 1 &&
						goalWtActive &&
						eligibleCandidates.some(
							(other) =>
								other.id !== fresh.id &&
								this.resolveWorktreeKey(other) === worktreeKey &&
								canRunInParallelWith(other, [fresh]),
						);
					plannedMode = hasDisjointReadyPeer ? "slot" : "primary";
				} else {
					const canParallelize =
						!primaryBusy.has(worktreeKey) &&
						goalWtActive &&
						maxSlots > 1 &&
						activeList.length < maxSlots &&
						canRunInParallelWith(fresh, activeList);
					if (!canParallelize) {
						logger.debug(
							`[Router] Deferring ${pearl.id}: shared worktree '${worktreeKey}' busy (${activeList.length} active, primaryBusy=${primaryBusy.has(worktreeKey)})`,
							{ pearlId: pearl.id },
						);
						continue;
					}
					plannedMode = "slot";
				}
			}

			const piped = await this.dataPiper.pipeData(pearl.id);
			if (piped) {
				logger.info(`[Router] Piped data for ${pearl.id}`);
			}

			const currentPearl = await this.pearls.get(pearl.id);
			if (currentPearl.context && JSON.stringify(currentPearl.context).includes("{{steps.")) {
				logger.info(`[Router] Skipping ${pearl.id} (waiting for dependency data)`, {
					pearlId: pearl.id,
				});
				continue;
			}

			if (this.queue.getActiveTicket(pearl.id)) {
				logger.debug(`[Router] Pearl ${pearl.id} already has ticket (race avoided)`, {
					pearlId: pearl.id,
				});
				continue;
			}

			// Enforce optional budget fences before dispatching
			const budgetDecision = (currentPearl.context?.last_decision as { option_id?: string } | undefined)?.option_id;
			if (this.activityStore && budgetDecision !== "override_budget") {
				const overridePreset =
					typeof currentPearl.context?.autonomy_preset === "string"
						? currentPearl.context.autonomy_preset
						: undefined;
				const effective = this.getEffectivePolicy(overridePreset);
				const pearlUsage = this.activityStore.getUsageRollup({ pearlId: pearl.id });
				const moleculeId = currentPearl.parent || pearl.id;
				const moleculeUsage = this.activityStore.getUsageRollup({ moleculeId });
				const fence = evaluateBudgetFence(
					{
						ticketCostUsd: pearlUsage.costUsd,
						moleculeCostUsd: moleculeUsage.costUsd,
						moleculeUsedTokens: moleculeUsage.usedTokens,
					},
					effective.policy,
				);
				if (fence.exceeded) {
					logger.warn(`[Router] Budget fence exceeded for ${pearl.id}: ${fence.reason}`, {
						pearlId: pearl.id,
					});
					await requestHumanDecision(
						pearl.id,
						{
							question: `Budget fence reached: ${fence.reason}. Continue execution?`,
							allow_free_text: true,
							options: [
								{ id: "override_budget", label: "Approve budget increase and continue", recommended: true },
								{ id: "pause_work", label: "Keep paused to stop spend", recommended: false },
							],
						},
						this.pearls,
						(id, dec) => this.emitEvent("decision:requested", { pearlId: id, decision: dec }),
					);
					continue;
				}
			}

			let targetRole =
				currentPearl.context?.triage_pending === true
					? (typeof currentPearl.context.triage_role === "string" &&
						currentPearl.context.triage_role.trim()
							? currentPearl.context.triage_role.trim()
							: this.config.autonomy?.triageRole || "architect")
					: currentPearl.assignee ||
						(currentPearl.context?.role as string) ||
						(currentPearl.metadata?.role as string) ||
						"worker";
			if (!this.config.agents[targetRole as keyof typeof this.config.agents]) {
				logger.warn(
					`[Router] Role '${targetRole}' not found in config. Falling back to 'worker' for ${pearl.id}`,
				);
				targetRole = "worker";
			}

			logger.info(`[Router] Routing pearl ${pearl.id} to ${targetRole}`, {
				pearlId: pearl.id,
				targetRole,
			});
			if (worktreeKey && plannedMode) {
				const list = activeByWorktree.get(worktreeKey) || [];
				list.push(fresh);
				activeByWorktree.set(worktreeKey, list);
				if (plannedMode === "slot") {
					this.parallelSlotPearlIds.add(fresh.id);
				} else if (plannedMode === "primary") {
					primaryBusy.add(worktreeKey);
				}
			}
			this.queue.enqueue(pearl.id, currentPearl.priority, targetRole);
			this.emitEvent("ticket:queued", {
				pearlId: pearl.id,
				priority: currentPearl.priority,
				targetRole,
			});
		}
	}

	private async routeVerifyPearls() {
		const verifyPearls = await this.pearls.list("verify");
		for (const pearl of verifyPearls) {
			const active = this.queue.getActiveTicket(pearl.id);
			if (!active) {
				const fresh = await this.pearls.get(pearl.id);
				if (fresh.status !== "verify") continue;

				if (fresh.blockers && fresh.blockers.length > 0) {
					const openBlockers: string[] = [];
					for (const blockerId of fresh.blockers) {
						const blocker = await this.pearls.get(blockerId).catch(() => null);
						if (blocker && blocker.status !== "done") {
							openBlockers.push(blockerId);
						}
					}
					if (openBlockers.length > 0) {
						logger.warn(
							`[Router] Pearl ${fresh.id} is in verify but has unclosed blocking dependencies (${openBlockers.join(", ")}); returning to open to prevent deadlock.`,
							{ pearlId: fresh.id, openBlockers },
						);
						this.queue.clearSession(fresh.id);
						const bounced = await this.pearls.update(fresh.id, { status: "open" });
						await this.pearls.addComment(
							fresh.id,
							`Returned to open before verification: blocking dependency ${openBlockers.join(", ")} is not done.`,
						);
						this.emitEvent("pearl:updated", { pearlId: fresh.id, pearl: bounced });
						continue;
					}
				}

				if (this.queue.getActiveTicket(pearl.id)) {
					logger.debug(`[Router] Pearl ${pearl.id} already has ticket (race avoided)`, {
						pearlId: pearl.id,
					});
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

				this.queue.enqueue(pearl.id, fresh.priority, targetVerifier);
				this.emitEvent("ticket:queued", {
					pearlId: pearl.id,
					priority: fresh.priority,
					targetRole: targetVerifier,
				});
			} else if (!this.gatekeeperPools.has(active.target_role) && active.status !== "completed") {
				logger.warn(
					`[Router] Found zombie worker ticket for verify pearl ${pearl.id}. Cleaning up.`,
					{ pearlId: pearl.id, ticketId: active.id },
				);
				try {
					// @ts-expect-error - Accessing private DB for explicit cleanup
					this.queue.db.run(
						`UPDATE tickets SET status = 'completed', completed_at = ? WHERE id = ?`,
						[Date.now(), active.id],
					);
				} catch (e) {
					logger.error(`[Router] Failed to cleanup zombie ticket ${active.id}`, e);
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

	setActivityStore(store: ActivityStore): void {
		this.activityStore = store;
	}

	getActivityStore(): ActivityStore | undefined {
		return this.activityStore;
	}

	getTelemetry(pearlId: string): RuntimeTelemetry | undefined {
		return this.telemetry.get(pearlId);
	}

	getAllTelemetry(): Record<string, RuntimeTelemetry> {
		return Object.fromEntries(this.telemetry.entries());
	}

	getEffectivePolicy(overridePreset?: string): EffectiveAutonomyPolicy {
		return resolveEffectiveAutonomyPolicy(this.config.autonomy, overridePreset);
	}

	getRunEvidence(pearlId: string): ActiveRunEvidence | undefined {
		return this.runEvidence.get(pearlId);
	}

	pauseRunForDecision(pearlId: string): void {
		const controller = this.activeRunControllers.get(pearlId);
		if (!controller || controller.signal.aborted) return;
		this.decisionPausedRuns.add(pearlId);
		// Allow the ask_decision MCP HTTP response to flush before cancelling the ACP turn.
		setTimeout(() => {
			if (!controller.signal.aborted) {
				controller.abort("needs_human");
			}
		}, 150);
	}

	completeTriageTurn(pearlId: string): void {
		const controller = this.activeRunControllers.get(pearlId);
		if (!controller || controller.signal.aborted) return;
		this.completedTriageRuns.add(pearlId);
		// Allow the resolve_triage MCP HTTP response to flush before ending the read-only triage turn.
		setTimeout(() => {
			if (!controller.signal.aborted) {
				controller.abort("triage_resolved");
			}
		}, 150);
	}

	updateTelemetry(
		pearlId: string,
		patch: {
			state?: RuntimeActivityState;
			role?: string;
			runtime?: string;
			model?: string;
			effort?: "low" | "medium" | "high" | "xhigh";
			lastTool?: string;
			usage?: RuntimeUpdateEvent["usage"];
		},
	): RuntimeTelemetry {
		const prev = this.telemetry.get(pearlId);
		const next: RuntimeTelemetry = {
			pearlId,
			state: patch.state ?? prev?.state ?? "working",
			role: patch.role ?? prev?.role,
			runtime: patch.runtime ?? prev?.runtime,
			model: patch.model ?? prev?.model,
			effort: patch.effort ?? prev?.effort,
			lastTool: patch.lastTool ?? prev?.lastTool,
			usage: patch.usage ? { ...(prev?.usage || {}), ...patch.usage } : prev?.usage,
			updatedAt: Date.now(),
		};
		this.telemetry.set(pearlId, next);
		this.emitEvent("runtime:state", { pearlId, telemetry: next });
		return next;
	}

	public getCostMetrics(): {
		workspace: UsageSummary;
		byPearl: Record<string, UsageSummary>;
		byMolecule: Record<string, UsageSummary>;
		budget: {
			maxCostUsdPerTicket?: number;
			maxCostUsdPerMolecule?: number;
			maxTokensPerMolecule?: number;
		};
	} {
		const empty: UsageSummary = {
			runs: 0,
			inputTokens: 0,
			outputTokens: 0,
			usedTokens: 0,
			costUsd: 0,
			costEstimated: false,
			byModel: {},
			byRole: {},
		};
		const grouped = this.activityStore
			? this.activityStore.getUsageGrouped()
			: { workspace: empty, byPearl: {}, byMolecule: {} };
		const effective = this.getEffectivePolicy();
		return {
			...grouped,
			budget: {
				maxCostUsdPerTicket: effective.policy.maxCostUsdPerTicket,
				maxCostUsdPerMolecule: effective.policy.maxCostUsdPerMolecule,
				maxTokensPerMolecule: effective.policy.maxTokensPerMolecule,
			},
		};
	}

	private recordRuntimeUpdate(
		pearlId: string,
		ticketId: string,
		role: string,
		runtimeName: string,
		model: string | undefined,
		update: RuntimeUpdateEvent,
		moleculeId?: string,
	): void {
		this.emitEvent("runtime:update", {
			pearlId,
			ticketId,
			role,
			update,
		});

		const raw = update.raw as Record<string, any> | undefined;
		const extractedFromRaw =
			(Array.isArray(raw?.content)
				? raw.content
						.map((c: any) => c?.content?.text ?? c?.text)
						.filter(Boolean)
						.join("\n")
				: "") ||
			(Array.isArray(raw?.locations) && raw.locations[0]?.path
				? String(raw.locations[0].path)
				: "") ||
			(typeof raw?.rawInput?.command === "string" ? raw.rawInput.command : "");
		const rawContent =
			update.content ||
			extractedFromRaw ||
			(update.toolName ? `${update.kind}: ${update.toolName}` : "");
		const content =
			rawContent.length > 4000
				? `${rawContent.slice(0, 1500)}\n… (${rawContent.length - 4000} chars omitted) …\n${rawContent.slice(-2500)}`
				: rawContent;
		if (this.activityStore && content) {
			try {
				this.activityStore.append({
					pearlId,
					ticketId,
					kind: update.kind,
					role,
					toolName: update.toolName,
					content,
				});
			} catch (err) {
				logger.warn(`[ActivityStore] Failed to persist event for ${pearlId}: ${String(err)}`);
			}
		}

		let enrichedUsage = update.usage;
		if (update.usage) {
			const est = estimateUsageCostUsd(update.usage, model, runtimeName);
			enrichedUsage = {
				...update.usage,
				costUsd: est.costUsd > 0 ? est.costUsd : update.usage.costUsd,
			};
			if (this.activityStore) {
				try {
					this.activityStore.recordRunUsage({
						ticketId,
						pearlId,
						moleculeId: moleculeId || pearlId,
						role,
						runtime: runtimeName,
						model: model || null,
						inputTokens: update.usage.inputTokens,
						outputTokens: update.usage.outputTokens,
						usedTokens: update.usage.usedTokens,
						contextSize: update.usage.contextSize,
						costUsd: est.costUsd,
						costEstimated: est.estimated,
					});
				} catch (err) {
					logger.warn(`[ActivityStore] Failed to persist run usage for ${pearlId}: ${String(err)}`);
				}
			}
		}

		if (
			update.kind === "tool_call" &&
			update.toolName &&
			!/submit_work|fail_work|approve_work|reject_work/i.test(update.toolName)
		) {
			const ev = this.runEvidence.get(pearlId);
			if (ev) ev.toolCallsCount += 1;
		}

		// Soft thrashing guard (O5): warn once per run if a worker crosses 110k tokens or 60 tool calls
		if (role === "worker" && !this.thrashWarnedTickets.has(ticketId)) {
			const ev = this.runEvidence.get(pearlId);
			const usedTokens = enrichedUsage?.usedTokens ?? 0;
			const toolCalls = ev?.toolCallsCount ?? 0;
			if (usedTokens >= 110_000 || toolCalls >= 60) {
				this.thrashWarnedTickets.add(ticketId);
				const detail =
					usedTokens >= 110_000
						? `${Math.round(usedTokens / 1000)}k tokens`
						: `${toolCalls} tool calls`;
				logger.warn(
					`[Conductor] High run churn on ${pearlId} (${detail} without submission).`,
					{ pearlId, ticketId, usedTokens, toolCalls },
				);
				void this.pearls
					.addComment(
						pearlId,
						`High run churn detected (${detail} without submission) — consider narrowing slice scope or using Handover fresh if stalled.`,
					)
					.catch(() => {});
			}
		}

		const prev = this.telemetry.get(pearlId);
		const nextState: RuntimeActivityState = update.activityState ?? "working";
		const stateChanged = !prev || prev.state !== nextState;
		const usageChanged = Boolean(enrichedUsage);
		const toolChanged = Boolean(update.toolName && update.toolName !== prev?.lastTool);
		if (stateChanged || usageChanged || toolChanged) {
			this.updateTelemetry(pearlId, {
				state: nextState,
				role,
				runtime: runtimeName,
				model,
				lastTool: update.toolName,
				usage: enrichedUsage,
			});
		}
	}
}
