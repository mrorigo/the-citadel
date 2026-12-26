import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Server, ServerWebSocket } from "bun";
import { loadConfig, resetConfig } from "../config";
import { ConfigSchema } from "../config/schema";
import { ActivityStore } from "../core/activity-store";
import { BrainIndex, type BrainKind } from "../core/brain";
import { FormulaRegistry, getFormulaRegistry } from "../core/formula";
import { logger } from "../core/logger";
import { type PearlStatus, PearlStatusSchema, PearlsClient, getPearls } from "../core/pearls";
import { ProjectRegistry } from "../core/projects";
import { WorkQueue, getQueue } from "../core/queue";
import { ChatOpsManager } from "../services/chatops/manager";
import { Conductor, type ConductorEvent } from "../services/conductor";
import { type CreateGoalRequest, GoalRunner } from "../services/goal-runner";
import { TriggerManager } from "../services/trigger-manager";
import { WorkflowEngine, getWorkflowEngine } from "../services/workflow-engine";
import { WorktreeManager } from "../services/worktree-manager";
import { parseMcpMode } from "./mcp-resources";
import { CitadelMcpHandler } from "./mcp-server";
import { discoverPresetModels } from "./model-discovery";
import {
	handleChatOpsRoutes as dispatchChatOpsRoutes,
	resolveInboundDecision,
} from "./routes/chatops";
import { handleTriggerRoutes as dispatchTriggerRoutes } from "./routes/triggers";
import { handlePearlRoutes as dispatchPearlRoutes } from "./routes/pearls";
import {
	handleProjectRoutes as dispatchProjectRoutes,
	handleSystemRoutes as dispatchSystemRoutes,
} from "./routes/projects";
import {
	extractBearerOrQueryToken,
	handleRunnerBundleRoutes as dispatchRunnerBundleRoutes,
	handleRunnerRoutes as dispatchRunnerRoutes,
} from "./routes/runners";
import {
	handleBrainAndFormulaRoutes as dispatchBrainAndFormulaRoutes,
	handleWorkflowRoutes as dispatchWorkflowRoutes,
} from "./routes/workflows";
import { RunnerHub, type RunnerTokenRecord } from "./runner-hub";
import { WorkspaceManager, type WorkspaceContext } from "./workspace-manager";

export interface ProjectContextBundle {
	conductor: Conductor;
	pearls: PearlsClient;
	queue: WorkQueue;
	workflowEngine: WorkflowEngine;
	worktrees?: WorktreeManager;
	formulasDir: string;
	brainRootDir: string;
}

export interface DaemonServerOptions {
	conductor: Conductor;
	pearls?: PearlsClient;
	queue?: WorkQueue;
	workflowEngine?: WorkflowEngine;
	worktrees?: WorktreeManager;
	projectRegistry?: ProjectRegistry;
	runnerHub?: RunnerHub;
	activeProjectId?: string | null;
	onProjectSwitch?: (projectPath: string) => Promise<ProjectContextBundle>;
	host?: string;
	port?: number;
	token?: string;
	formulasDir?: string;
	brainRootDir?: string;
	staticDir?: string;
}

interface WsClientData {
	kind: "client" | "runner";
	subscribedPearlId?: string;
	runnerToken?: RunnerTokenRecord;
}

const FORMULA_NAME_REGEX = /^[a-zA-Z0-9_-]+$/;

export class DaemonServer {
	private conductor: Conductor;
	private pearls: PearlsClient;
	private queue: WorkQueue;
	private workflowEngine: WorkflowEngine;
	private goalRunner: GoalRunner;
	private worktrees?: WorktreeManager;
	private projectRegistry: ProjectRegistry;
	private runnerHub: RunnerHub;
	private chatOps: ChatOpsManager;
	private triggerManager: TriggerManager;
	private workspaceManager: WorkspaceManager;
	private activeProjectId: string | null;
	private onProjectSwitch?: (projectPath: string) => Promise<ProjectContextBundle>;
	private mcpHandler: CitadelMcpHandler;
	private host: string;
	private port: number;
	private token?: string;
	private formulasDir: string;
	private brainRootDir: string;
	private staticDir?: string;
	private hasCustomPearls: boolean;

	private server: Server<WsClientData> | null = null;
	private clients = new Set<ServerWebSocket<WsClientData>>();
	private eventListener: ((event: ConductorEvent) => void) | null = null;
	private modelCache = new Map<string, { models: string[]; fetchedAt: number }>();

	constructor(options: DaemonServerOptions) {
		this.conductor = options.conductor;
		this.hasCustomPearls = Boolean(options.pearls);
		this.pearls = options.pearls || options.conductor.getPearlsClient() || getPearls();
		this.queue = options.queue || options.conductor.getQueueInstance() || getQueue();
		this.workflowEngine = options.workflowEngine || getWorkflowEngine();
		this.worktrees = options.worktrees;
		this.goalRunner = new GoalRunner(this.pearls, this.workflowEngine, this.worktrees);
		this.projectRegistry = options.projectRegistry || new ProjectRegistry();
		this.runnerHub =
			options.runnerHub ||
			new RunnerHub({
				onEvent: (event) => {
					this.broadcastRaw(event);
				},
			});
		this.conductor.setRunnerHub(this.runnerHub, () => this.url);
		this.chatOps = new ChatOpsManager();
		this.triggerManager = new TriggerManager({
			workflowEngine: this.workflowEngine,
			pearls: this.pearls,
			conductor: this.conductor,
		});
		this.onProjectSwitch = options.onProjectSwitch;
		this.brainRootDir = options.brainRootDir || process.cwd();
		const initialActivityStore = new ActivityStore(
			join(this.brainRootDir, ".citadel", "activity.sqlite"),
		);
		this.conductor.setActivityStore(initialActivityStore);
		this.workspaceManager = new WorkspaceManager({
			projectRegistry: this.projectRegistry,
			runnerHub: this.runnerHub,
			getDaemonUrl: () => this.url,
			daemonToken: options.token,
			onEvent: (projectId, event) => {
				this.broadcast({ ...event, projectId });
			},
		});
		if (options.activeProjectId !== undefined) {
			this.activeProjectId = options.activeProjectId;
		} else if (existsSync(join(this.brainRootDir, ".pearls"))) {
			try {
				const reg = this.projectRegistry.register(this.brainRootDir);
				this.activeProjectId = reg.id;
			} catch {
				this.activeProjectId = null;
			}
		} else {
			this.activeProjectId = null;
		}
		if (this.activeProjectId) {
			this.workspaceManager.registerExisting({
				projectId: this.activeProjectId,
				projectPath: this.brainRootDir,
				config: ConfigSchema.parse({
					providers: {},
					agents: {},
					pearls: {},
				}),
				conductor: this.conductor,
				pearls: this.pearls,
				queue: this.queue,
				activityStore: initialActivityStore,
				workflowEngine: this.workflowEngine,
				goalRunner: this.goalRunner,
				worktrees: this.worktrees,
				chatOps: this.chatOps,
				formulasDir: options.formulasDir || join(this.brainRootDir, ".citadel", "formulas"),
				brainRootDir: this.brainRootDir,
				hasCustomPearls: this.hasCustomPearls,
			});
		}
		this.mcpHandler = new CitadelMcpHandler({
			conductor: this.conductor,
			pearls: this.pearls,
			workflowEngine: this.workflowEngine,
			worktrees: this.worktrees,
			getWorktrees: () => this.worktrees,
			getBrainRootDir: () => this.brainRootDir,
			workspaceManager: this.workspaceManager,
			runnerHub: this.runnerHub,
			getActiveWorkspaceId: () => this.activeProjectId,
			selectWorkspace: async (projectId: string) => {
				const proj = this.projectRegistry.get(projectId);
				if (!proj) throw new Error(`Workspace not found: ${projectId}`);
				await this.switchProjectContext(proj.path, proj.id);
			},
		});
		this.host = options.host || "127.0.0.1";
		this.port = options.port ?? 4141;
		this.token = options.token;
		this.formulasDir = options.formulasDir || resolve(this.brainRootDir, ".citadel", "formulas");
		this.staticDir = options.staticDir;
	}

	private getHealthChecks() {
		const hasBin = (bin: string) =>
			spawnSync("which", [bin], { stdio: "ignore" }).status === 0;
		const home = homedir();
		const presetSpecs: Array<{
			preset: string;
			bin: string;
			authOk: () => boolean;
			authHint: string;
		}> = [
			{
				preset: "claude-code",
				bin: "claude",
				authOk: () => Boolean(process.env.ANTHROPIC_API_KEY) || existsSync(join(home, ".claude")),
				authHint: "ANTHROPIC_API_KEY or ~/.claude",
			},
			{
				preset: "codex",
				bin: "codex",
				authOk: () => Boolean(process.env.OPENAI_API_KEY) || existsSync(join(home, ".codex")),
				authHint: "OPENAI_API_KEY or ~/.codex",
			},
			{
				preset: "gemini",
				bin: "gemini",
				authOk: () => Boolean(process.env.GEMINI_API_KEY) || existsSync(join(home, ".gemini")),
				authHint: "GEMINI_API_KEY or ~/.gemini",
			},
			{
				preset: "opencode",
				bin: "opencode",
				authOk: () => existsSync(join(home, ".config", "opencode")) || existsSync(join(home, ".local", "share", "opencode")),
				authHint: "~/.config/opencode",
			},
			{
				preset: "ollama-opencode",
				bin: "ollama",
				authOk: () => true,
				authHint: "local ollama",
			},
		];
		const presets = presetSpecs.map((p) => ({
			preset: p.preset,
			command: p.bin,
			installed: hasBin(p.bin),
			authConfigured: p.authOk(),
			authHint: p.authHint,
		}));
		const runners = this.runnerHub.listRunners();
		const activeWorktrees = this.worktrees
			? this.worktrees.list().filter((w) => w.status === "active").length
			: 0;
		return {
			prl: hasBin("prl"),
			git: hasBin("git"),
			acpAgents: presets.filter((p) => p.installed).map((p) => p.command),
			presets,
			runners: {
				online: runners.length,
				total: runners.length,
			},
			activeWorktrees,
			initialized: existsSync(join(this.brainRootDir, ".pearls")),
		};
	}

	private discoverModels(preset: string, forceRefresh = false): string[] {
		const cached = this.modelCache.get(preset);
		if (!forceRefresh && cached && Date.now() - cached.fetchedAt < 60_000) {
			return cached.models;
		}
		const deduped = discoverPresetModels(preset);
		this.modelCache.set(preset, { models: deduped, fetchedAt: Date.now() });
		return deduped;
	}

	private async switchProjectContext(projectPath: string, projectId: string): Promise<void> {
		let ctx: WorkspaceContext;
		if (this.onProjectSwitch) {
			const bundle = await this.onProjectSwitch(projectPath);
			const activityStore =
				bundle.conductor.getActivityStore() ||
				new ActivityStore(join(projectPath, ".citadel", "activity.sqlite"));
			bundle.conductor.setActivityStore(activityStore);
			bundle.conductor.setRunnerHub(this.runnerHub, () => this.url);
			ctx = {
				projectId,
				projectPath,
				config: await loadConfig({ cwd: projectPath, allowDefault: true, isolated: true }),
				conductor: bundle.conductor,
				pearls: bundle.pearls,
				queue: bundle.queue,
				activityStore,
				workflowEngine: bundle.workflowEngine,
				goalRunner: new GoalRunner(bundle.pearls, bundle.workflowEngine, bundle.worktrees),
				worktrees: bundle.worktrees,
				chatOps: new ChatOpsManager(),
				formulasDir: bundle.formulasDir,
				brainRootDir: bundle.brainRootDir,
				hasCustomPearls: false,
			};
			this.workspaceManager.registerExisting(ctx);
		} else {
			ctx = await this.workspaceManager.loadWorkspace(projectId, projectPath);
		}

		this.conductor = ctx.conductor;
		this.pearls = ctx.pearls;
		this.queue = ctx.queue;
		this.workflowEngine = ctx.workflowEngine;
		this.worktrees = ctx.worktrees;
		this.formulasDir = ctx.formulasDir;
		this.brainRootDir = ctx.brainRootDir;
		this.goalRunner = ctx.goalRunner;
		this.chatOps = ctx.chatOps;
		this.activeProjectId = projectId;
		this.projectRegistry.setLastActiveId(projectId);
		this.conductor.emitEvent("project:switched", { projectId, path: projectPath });
	}

	public get url(): string {
		if (!this.server) return `http://${this.host}:${this.port}`;
		return `http://${this.server.hostname}:${this.server.port}`;
	}

	public get actualPort(): number {
		return this.server?.port ?? this.port;
	}

	public getRunnerHub(): RunnerHub {
		return this.runnerHub;
	}

	private isAuthorized(req: Request, url: URL): boolean {
		if (!this.token) return true;
		const authHeader = req.headers.get("authorization");
		if (authHeader === `Bearer ${this.token}`) return true;
		if (url.searchParams.get("token") === this.token) return true;
		return false;
	}

	private isAuthorizedOrRunner(req: Request, url: URL): boolean {
		if (this.isAuthorized(req, url)) return true;
		const runnerToken = extractBearerOrQueryToken(req, url);
		return Boolean(this.runnerHub.verifyToken(runnerToken));
	}

	private json(data: unknown, status = 200): Response {
		return new Response(JSON.stringify(data), {
			status,
			headers: {
				"content-type": "application/json",
				"access-control-allow-origin": "*",
				"access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
				"access-control-allow-headers": "content-type, authorization",
			},
		});
	}

	private broadcastRaw(event: unknown): void {
		const payload = JSON.stringify(event);
		for (const ws of this.clients) {
			try {
				ws.send(payload);
			} catch (err) {
				logger.debug("[DaemonServer] Failed to send WS frame", { error: String(err) });
			}
		}
	}

	private broadcast(event: ConductorEvent): void {
		const payload = JSON.stringify(event);
		for (const ws of this.clients) {
			try {
				if (ws.data?.subscribedPearlId && event.pearlId && event.pearlId !== ws.data.subscribedPearlId) {
					continue;
				}
				ws.send(payload);
			} catch (err) {
				logger.debug("[DaemonServer] Failed to send WS frame", { error: String(err) });
			}
		}
	}

	private async handleApi(req: Request, url: URL): Promise<Response> {
		if (req.method === "OPTIONS") {
			return new Response(null, {
				status: 204,
				headers: {
					"access-control-allow-origin": "*",
					"access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
					"access-control-allow-headers": "content-type, authorization",
				},
			});
		}

		const path = url.pathname;
		const method = req.method;

		// Runner job bundle transfer authenticates with a runner token
		if (path.startsWith("/api/runners/jobs/")) {
			const bundleResponse = await dispatchRunnerBundleRoutes(
				{
					runnerHub: this.runnerHub,
					getDaemonUrl: () => this.url,
					json: (data, status) => this.json(data, status),
				},
				req,
				url,
				path,
				method,
			);
			if (bundleResponse) return bundleResponse;
		}

		if (!this.isAuthorized(req, url)) {
			return this.json({ error: "Unauthorized" }, 401);
		}

		try {
			const response =
				(await dispatchRunnerRoutes(
					{
						runnerHub: this.runnerHub,
						getDaemonUrl: () => this.url,
						json: (data, status) => this.json(data, status),
					},
					req,
					path,
					method,
				)) ??
				(await this.handleProjectRoutes(req, path, method)) ??
				(await this.handleSystemRoutes(req, url, path, method)) ??
				(await dispatchChatOpsRoutes(
					{
						chatOps: this.chatOps,
						pearls: this.pearls,
						conductor: this.conductor,
						json: (data, status) => this.json(data, status),
					},
					req,
					path,
					method,
				)) ??
				(await dispatchTriggerRoutes(
					{
						triggerManager: this.triggerManager,
						json: (data, status) => this.json(data, status),
					},
					req,
					path,
					method,
				)) ??
				(await this.handlePearlRoutes(req, url, path, method)) ??
				(await this.handleWorkflowRoutes(req, path, method)) ??
				(await this.handleBrainAndFormulaRoutes(req, path, method));
			return response ?? this.json({ error: "Not found" }, 404);
		} catch (error: unknown) {
			const message = error instanceof Error ? error.message : String(error);
			logger.error(`[DaemonServer] API error on ${method} ${path}:`, error);
			return this.json({ error: message }, 500);
		}
	}

	private getProjectRouteContext() {
		return {
			projectRegistry: this.projectRegistry,
			workspaceManager: this.workspaceManager,
			conductor: this.conductor,
			getActiveProjectId: () => this.activeProjectId,
			setActiveProjectId: (id: string | null) => {
				this.activeProjectId = id;
			},
			getBrainRootDir: () => this.brainRootDir,
			switchProjectContext: (projectPath: string, projectId: string) =>
				this.switchProjectContext(projectPath, projectId),
			discoverModels: (preset: string, forceRefresh?: boolean) =>
				this.discoverModels(preset, forceRefresh),
			getHealthChecks: () => this.getHealthChecks(),
			json: (data: unknown, status?: number) => this.json(data, status),
		};
	}

	private getWorkflowRouteContext() {
		return {
			goalRunner: this.goalRunner,
			workflowEngine: this.workflowEngine,
			pearls: this.pearls,
			conductor: this.conductor,
			worktrees: this.worktrees,
			brainRootDir: this.brainRootDir,
			formulasDir: this.formulasDir,
			json: (data: unknown, status?: number) => this.json(data, status),
		};
	}

	private async handleProjectRoutes(req: Request, path: string, method: string): Promise<Response | null> {
		return dispatchProjectRoutes(this.getProjectRouteContext(), req, path, method);
	}

	private async handleSystemRoutes(
		req: Request,
		url: URL,
		path: string,
		method: string,
	): Promise<Response | null> {
		return dispatchSystemRoutes(this.getProjectRouteContext(), req, url, path, method);
	}

	private async handlePearlRoutes(
		req: Request,
		url: URL,
		path: string,
		method: string,
	): Promise<Response | null> {
		return dispatchPearlRoutes(
			{
				pearls: this.pearls,
				queue: this.queue,
				conductor: this.conductor,
				worktrees: this.worktrees,
				brainRootDir: this.brainRootDir,
				hasCustomPearls: this.hasCustomPearls,
				json: (data, status) => this.json(data, status),
			},
			req,
			url,
			path,
			method,
		);
	}

	private async handleWorkflowRoutes(
		req: Request,
		path: string,
		method: string,
	): Promise<Response | null> {
		return dispatchWorkflowRoutes(this.getWorkflowRouteContext(), req, path, method);
	}

	private async handleBrainAndFormulaRoutes(
		req: Request,
		path: string,
		method: string,
	): Promise<Response | null> {
		return dispatchBrainAndFormulaRoutes(this.getWorkflowRouteContext(), req, path, method);
	}

	private async handleStatic(url: URL): Promise<Response> {
		if (!this.staticDir || !existsSync(this.staticDir)) {
			return this.json({
				name: "The Citadel Daemon",
				status: "running",
				api: "/api/health",
				ws: "/ws",
			});
		}

		const relPath = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
		const fullPath = resolve(this.staticDir, relPath);
		if (!fullPath.startsWith(resolve(this.staticDir))) {
			return new Response("Forbidden", { status: 403 });
		}

		const file = Bun.file(fullPath);
		if (await file.exists()) {
			return new Response(file);
		}

		// SPA fallback to index.html
		const indexFile = Bun.file(join(this.staticDir, "index.html"));
		if (await indexFile.exists()) {
			return new Response(indexFile);
		}
		return new Response("Not Found", { status: 404 });
	}

	public start(): Server<WsClientData> {
		if (this.server) return this.server;

		this.eventListener = (event: ConductorEvent) => {
			this.broadcast(event);
			if (event.type === "decision:requested") {
				const pearl = event.pearl as
					| {
							id: string;
							title: string;
							context?: {
								pending_decision?: {
									question: string;
									options?: Array<{ id: string; label: string; rationale?: string; recommended?: boolean }>;
								};
							};
					  }
					| undefined;
				const pd = pearl?.context?.pending_decision;
				if (pearl && pd) {
					void this.chatOps.notifyDecision({
						pearlId: pearl.id,
						title: pearl.title,
						question: pd.question,
						options: pd.options || [],
					});
				}
			}
		};
		if (!this.activeProjectId) {
			this.conductor.on("event", this.eventListener);
		}
		this.runnerHub.startHeartbeatSweep();
		void loadConfig({ cwd: this.brainRootDir, allowDefault: true })
			.then((cfg) => {
				this.chatOps.configure(cfg.notifications, (reply) =>
					resolveInboundDecision(this.pearls, this.conductor, reply),
				);
				this.triggerManager.configure(cfg.triggers);
			})
			.catch(() => {});

		this.server = Bun.serve<WsClientData>({
			hostname: this.host,
			port: this.port,
			fetch: (req, server) => {
				const url = new URL(req.url);

				if (url.pathname === "/ws") {
					if (!this.isAuthorized(req, url)) {
						return new Response("Unauthorized", { status: 401 });
					}
					const subscribedPearlId = url.searchParams.get("pearlId") || undefined;
					if (server.upgrade(req, { data: { kind: "client", subscribedPearlId } })) {
						return undefined;
					}
					return new Response("WebSocket upgrade failed", { status: 400 });
				}

				if (url.pathname === "/ws/runner") {
					const rawToken = extractBearerOrQueryToken(req, url);
					const runnerToken = this.runnerHub.verifyToken(rawToken);
					if (!runnerToken) {
						return new Response("Unauthorized runner token", { status: 401 });
					}
					if (server.upgrade(req, { data: { kind: "runner", runnerToken } })) {
						return undefined;
					}
					return new Response("WebSocket upgrade failed", { status: 400 });
				}

				if (url.pathname === "/mcp") {
					if (req.method === "OPTIONS") {
						return new Response(null, {
							status: 204,
							headers: {
								"access-control-allow-origin": "*",
								"access-control-allow-methods": "POST, DELETE, OPTIONS",
								"access-control-allow-headers": "content-type, authorization, mcp-session-id, accept",
								"access-control-expose-headers": "mcp-session-id",
							},
						});
					}
					if (!this.isAuthorizedOrRunner(req, url)) {
						return this.json({ error: "Unauthorized" }, 401);
					}
					if (req.method === "GET") {
						return new Response("SSE stream not supported", {
							status: 405,
							headers: { allow: "POST, DELETE, OPTIONS" },
						});
					}
					if (req.method === "DELETE") {
						return new Response(null, { status: 204 });
					}
					if (req.method !== "POST") {
						return new Response("Method Not Allowed", { status: 405 });
					}
					return (async () => {
						try {
							const body = (await req.json()) as {
								jsonrpc: "2.0";
								id?: string | number | null;
								method: string;
								params?: Record<string, unknown>;
							};
							const sessionId =
								req.headers.get("mcp-session-id") ||
								(body.method === "initialize" ? crypto.randomUUID() : undefined);
							const extraHeaders: Record<string, string> = {
								"access-control-allow-origin": "*",
								"access-control-expose-headers": "mcp-session-id",
							};
							if (sessionId) extraHeaders["mcp-session-id"] = sessionId;

							const wsParam = url.searchParams.get("workspace");
							const mode = parseMcpMode(url.searchParams.get("mode"));
							if (body.id === undefined || body.method?.startsWith("notifications/")) {
								await this.mcpHandler.handle(body, wsParam, mode).catch(() => {});
								return new Response(null, { status: 202, headers: extraHeaders });
							}
							const response = await this.mcpHandler.handle(body, wsParam, mode);
							return new Response(JSON.stringify(response), {
								status: 200,
								headers: { "content-type": "application/json", ...extraHeaders },
							});
						} catch (err) {
							return this.json(
								{
									jsonrpc: "2.0",
									id: null,
									error: { code: -32700, message: `Parse error: ${String(err)}` },
								},
								400,
							);
						}
					})();
				}

				if (url.pathname.startsWith("/api/")) {
					return this.handleApi(req, url);
				}

				return this.handleStatic(url);
			},
			websocket: {
				open: (ws) => {
					if (ws.data?.kind === "runner" && ws.data.runnerToken) {
						this.runnerHub.handleSocketOpen(ws, ws.data.runnerToken);
						return;
					}
					this.clients.add(ws);
					ws.send(
						JSON.stringify({
							type: "conductor:status",
							timestamp: new Date().toISOString(),
							...this.conductor.getStatus(),
						}),
					);
				},
				close: (ws) => {
					if (ws.data?.kind === "runner") {
						this.runnerHub.handleSocketClose(ws);
						return;
					}
					this.clients.delete(ws);
				},
				message: (ws, message) => {
					if (ws.data?.kind === "runner") {
						this.runnerHub.handleSocketMessage(ws, String(message));
						return;
					}
					try {
						const parsed = JSON.parse(String(message)) as { subscribePearlId?: string | null };
						if ("subscribePearlId" in parsed) {
							ws.data = {
								kind: "client",
								subscribedPearlId: parsed.subscribePearlId || undefined,
							};
						}
					} catch {
						// Ignore malformed client frames
					}
				},
			},
		});

		logger.info(`[DaemonServer] Listening on ${this.url}`);
		return this.server;
	}

	public stop(): void {
		void this.workspaceManager.stopAll();
		this.chatOps.stop();
		this.triggerManager.stop();
		this.runnerHub.stop();
		if (this.eventListener) {
			this.conductor.off("event", this.eventListener);
			this.eventListener = null;
		}
		for (const ws of this.clients) {
			try {
				ws.close();
			} catch {
				// ignore
			}
		}
		this.clients.clear();
		if (this.server) {
			this.server.stop(true);
			this.server = null;
			logger.info("[DaemonServer] Stopped");
		}
	}
}

export function startDaemon(options: DaemonServerOptions): DaemonServer {
	const daemon = new DaemonServer(options);
	daemon.start();
	return daemon;
}
