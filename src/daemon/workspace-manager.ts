import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../config";
import type { CitadelConfig } from "../config/schema";
import { ActivityStore } from "../core/activity-store";
import { FormulaRegistry } from "../core/formula";
import { logger } from "../core/logger";
import { PearlsClient } from "../core/pearls";
import type { ProjectRegistry } from "../core/projects";
import { WorkQueue } from "../core/queue";
import { ChatOpsManager } from "../services/chatops/manager";
import { Conductor, type ConductorEvent } from "../services/conductor";
import { GoalRunner } from "../services/goal-runner";
import { WorkflowEngine } from "../services/workflow-engine";
import { WorktreeManager } from "../services/worktree-manager";
import { resolveInboundDecision } from "./routes/chatops";
import type { RunnerHub } from "./runner-hub";

export interface WorkspaceContext {
	projectId: string;
	projectPath: string;
	config: CitadelConfig;
	conductor: Conductor;
	pearls: PearlsClient;
	queue: WorkQueue;
	activityStore: ActivityStore;
	workflowEngine: WorkflowEngine;
	goalRunner: GoalRunner;
	worktrees?: WorktreeManager;
	chatOps: ChatOpsManager;
	formulasDir: string;
	brainRootDir: string;
	hasCustomPearls: boolean;
	eventListener?: (event: ConductorEvent) => void;
}

export interface WorkspaceSummary {
	id: string;
	name: string;
	path: string;
	loaded: boolean;
	running: boolean;
	activeTickets: number;
	needsHumanCount: number;
}

export interface WorkspaceManagerOptions {
	projectRegistry: ProjectRegistry;
	runnerHub: RunnerHub;
	getDaemonUrl: () => string;
	daemonToken?: string;
	onEvent: (projectId: string, event: ConductorEvent) => void;
}

export class WorkspaceManager {
	private workspaces = new Map<string, WorkspaceContext>();
	private loading = new Map<string, Promise<WorkspaceContext>>();

	constructor(private options: WorkspaceManagerOptions) {}

	registerExisting(ctx: WorkspaceContext): void {
		const prev = this.workspaces.get(ctx.projectId);
		if (prev && prev !== ctx) {
			prev.chatOps.stop();
			if (prev.eventListener) {
				prev.conductor.off("event", prev.eventListener);
			}
		}
		this.attachEvents(ctx);
		this.workspaces.set(ctx.projectId, ctx);
	}

	getLoaded(projectId: string): WorkspaceContext | undefined {
		return this.workspaces.get(projectId);
	}

	resolveId(idOrName?: string | null): string | null {
		if (!idOrName) return null;
		if (this.workspaces.has(idOrName)) return idOrName;
		const byId = this.options.projectRegistry.get(idOrName);
		if (byId) return byId.id;
		const byName = this.options.projectRegistry
			.list()
			.find((p) => p.name.toLowerCase() === idOrName.toLowerCase());
		return byName?.id ?? null;
	}

	async getOrLoad(projectId: string): Promise<WorkspaceContext> {
		const existing = this.workspaces.get(projectId);
		if (existing) return existing;

		const record = this.options.projectRegistry.get(projectId);
		if (!record) {
			throw new Error(`Workspace not found: ${projectId}`);
		}
		return this.loadWorkspace(record.id, record.path);
	}

	async loadWorkspace(projectId: string, projectPath: string): Promise<WorkspaceContext> {
		const existing = this.workspaces.get(projectId);
		if (existing) return existing;

		const inflight = this.loading.get(projectId);
		if (inflight) return inflight;

		const loadPromise = this.doLoadWorkspace(projectId, projectPath).finally(() => {
			this.loading.delete(projectId);
		});
		this.loading.set(projectId, loadPromise);
		return loadPromise;
	}

	private async doLoadWorkspace(projectId: string, projectPath: string): Promise<WorkspaceContext> {
		const config = await loadConfig({ cwd: projectPath, allowDefault: true, isolated: true });
		const pearls = new PearlsClient(join(projectPath, ".pearls"));
		const queue = new WorkQueue(join(projectPath, ".citadel", "queue.sqlite"));
		const activityStore = new ActivityStore(join(projectPath, ".citadel", "activity.sqlite"));
		const formulasDir = join(projectPath, ".citadel", "formulas");
		const registry = new FormulaRegistry(formulasDir);
		const workflowEngine = new WorkflowEngine(registry, pearls);
		const worktrees = new WorktreeManager({
			repoRoot: projectPath,
			basePort: config.worktree?.basePort,
			setupCommand: config.worktree?.setupCommand,
		});
		const goalRunner = new GoalRunner(pearls, workflowEngine, worktrees);
		const conductor = new Conductor(
			pearls,
			queue,
			config,
			undefined,
			undefined,
			worktrees,
			projectPath,
		);
		conductor.setSelfMcpUrl(
			`${this.options.getDaemonUrl()}/mcp?workspace=${encodeURIComponent(projectId)}`,
			this.options.daemonToken,
		);
		conductor.setRunnerHub(this.options.runnerHub, this.options.getDaemonUrl);
		conductor.setActivityStore(activityStore);

		const chatOps = new ChatOpsManager();
		chatOps.configure(config.notifications, (reply) =>
			resolveInboundDecision(pearls, conductor, reply),
		);

		const ctx: WorkspaceContext = {
			projectId,
			projectPath,
			config,
			conductor,
			pearls,
			queue,
			activityStore,
			workflowEngine,
			goalRunner,
			worktrees,
			chatOps,
			formulasDir,
			brainRootDir: projectPath,
			hasCustomPearls: false,
		};

		this.attachEvents(ctx);
		this.workspaces.set(projectId, ctx);
		logger.info(`[WorkspaceManager] Loaded workspace ${projectId} (${projectPath})`);
		return ctx;
	}

	private attachEvents(ctx: WorkspaceContext): void {
		if (ctx.eventListener) {
			ctx.conductor.off("event", ctx.eventListener);
		}
		const listener = (event: ConductorEvent) => {
			this.options.onEvent(ctx.projectId, event);
			if (event.type === "decision:requested") {
				const pearl = event.pearl as
					| {
							id: string;
							title: string;
							context?: {
								pending_decision?: {
									question: string;
									options?: Array<{
										id: string;
										label: string;
										rationale?: string;
										recommended?: boolean;
									}>;
								};
							};
					  }
					| undefined;
				const pd = pearl?.context?.pending_decision;
				if (pearl && pd) {
					void ctx.chatOps.notifyDecision({
						pearlId: pearl.id,
						title: pearl.title,
						question: pd.question,
						options: pd.options || [],
					});
				}
			}
		};
		ctx.eventListener = listener;
		ctx.conductor.on("event", listener);
	}

	async startWorkspace(projectId: string): Promise<WorkspaceContext> {
		const ctx = await this.getOrLoad(projectId);
		if (!ctx.conductor.getStatus().running) {
			await ctx.conductor.start();
		}
		return ctx;
	}

	async stopWorkspace(projectId: string): Promise<void> {
		const ctx = this.workspaces.get(projectId);
		if (!ctx) return;
		if (ctx.conductor.getStatus().running) {
			await ctx.conductor.stop();
		}
	}

	async unloadWorkspace(projectId: string): Promise<void> {
		const inflight = this.loading.get(projectId);
		if (inflight) {
			await inflight.catch(() => {});
		}
		const ctx = this.workspaces.get(projectId);
		if (!ctx) return;
		this.workspaces.delete(projectId);
		await this.stopWorkspaceContext(ctx);
	}

	private async stopWorkspaceContext(ctx: WorkspaceContext): Promise<void> {
		if (ctx.conductor.getStatus().running) {
			await ctx.conductor.stop().catch(() => {});
		}
		ctx.chatOps.stop();
		if (ctx.eventListener) {
			ctx.conductor.off("event", ctx.eventListener);
		}
	}

	async stopAll(): Promise<void> {
		const entries = Array.from(this.workspaces.values());
		this.workspaces.clear();
		for (const ctx of entries) {
			await this.stopWorkspaceContext(ctx);
		}
	}

	async listSummaries(): Promise<WorkspaceSummary[]> {
		const projects = this.options.projectRegistry.list();
		const summaries: WorkspaceSummary[] = [];
		for (const p of projects) {
			const ctx = this.workspaces.get(p.id);
			let needsHumanCount = 0;
			let activeTickets = 0;
			if (ctx && (ctx.hasCustomPearls || existsSync(join(ctx.brainRootDir, ".pearls")))) {
				try {
					const pearls = await ctx.pearls.list("needs_human");
					needsHumanCount = pearls.length;
				} catch {
					// ignore
				}
				activeTickets = ctx.queue
					.getAllTickets()
					.filter((t) => t.status === "processing" || t.status === "queued").length;
			}
			summaries.push({
				id: p.id,
				name: p.name,
				path: p.path,
				loaded: Boolean(ctx),
				running: ctx ? ctx.conductor.getStatus().running : false,
				activeTickets,
				needsHumanCount,
			});
		}
		return summaries;
	}

	getAllLoaded(): WorkspaceContext[] {
		return Array.from(this.workspaces.values());
	}
}
