import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Server, ServerWebSocket } from "bun";
import { loadConfig, resetConfig } from "../config";
import { ConfigSchema } from "../config/schema";
import { BrainIndex, type BrainKind } from "../core/brain";
import { FormulaRegistry, getFormulaRegistry } from "../core/formula";
import { logger } from "../core/logger";
import { type PearlStatus, PearlStatusSchema, PearlsClient, getPearls } from "../core/pearls";
import { ProjectRegistry } from "../core/projects";
import { WorkQueue, getQueue } from "../core/queue";
import { Conductor, type ConductorEvent } from "../services/conductor";
import { type CreateGoalRequest, GoalRunner } from "../services/goal-runner";
import { WorkflowEngine, getWorkflowEngine } from "../services/workflow-engine";
import { WorktreeManager } from "../services/worktree-manager";
import { CitadelMcpHandler } from "./mcp-server";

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
	subscribedPearlId?: string;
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
		this.goalRunner = new GoalRunner(this.pearls, this.workflowEngine);
		this.worktrees = options.worktrees;
		this.projectRegistry = options.projectRegistry || new ProjectRegistry();
		this.onProjectSwitch = options.onProjectSwitch;
		this.brainRootDir = options.brainRootDir || process.cwd();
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
		this.mcpHandler = new CitadelMcpHandler({
			conductor: this.conductor,
			pearls: this.pearls,
			workflowEngine: this.workflowEngine,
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
		const acpCandidates = ["claude", "codex", "gemini", "opencode", "ollama"];
		return {
			prl: hasBin("prl"),
			git: hasBin("git"),
			acpAgents: acpCandidates.filter((b) => hasBin(b)),
			initialized: existsSync(join(this.brainRootDir, ".pearls")),
		};
	}

	private discoverModels(preset: string, forceRefresh = false): string[] {
		const cached = this.modelCache.get(preset);
		if (!forceRefresh && cached && Date.now() - cached.fetchedAt < 60_000) {
			return cached.models;
		}

		let models: string[] = [];
		if (preset === "ollama-opencode") {
			const res = spawnSync("ollama", ["ls"], { encoding: "utf-8", timeout: 5000 });
			if (res.status === 0 && res.stdout) {
				models = res.stdout
					.split("\n")
					.slice(1)
					.map((line) => line.trim().split(/\s+/)[0] || "")
					.filter((name) => name.length > 0);
			}
		} else if (preset === "opencode") {
			const res = spawnSync("opencode", ["models"], { encoding: "utf-8", timeout: 8000 });
			if (res.status === 0 && res.stdout) {
				models = res.stdout
					.split("\n")
					.map((line) => line.trim())
					.filter((line) => line.length > 0 && line.includes("/") && !line.includes(" "));
			}
		} else if (preset === "codex") {
			const curated = [
				"gpt-6.3-astra",
				"gpt-6.2-astra",
				"gpt-6.2-sol",
				"gpt-6.1-terra",
				"gpt-6.1-sol",
				"gpt-6-astra",
				"gpt-6-sol",
				"gpt-6-luna",
			];
			const codexConfigPath = join(homedir(), ".codex", "config.toml");
			let configured: string | null = null;
			if (existsSync(codexConfigPath)) {
				try {
					const raw = readFileSync(codexConfigPath, "utf-8");
					const match = raw.match(/^\s*model\s*=\s*"([^"]+)"/m);
					if (match?.[1]) configured = match[1].trim();
				} catch {
					// ignore unreadable config
				}
			}
			models = configured
				? [configured, ...curated.filter((m) => m !== configured)]
				: curated;
		} else if (preset === "claude-code") {
			models = [
				"claude-opus-5-5",
				"claude-sonnet-5-5",
				"claude-haiku-5-5",
				"claude-fable-5-2",
				"opus",
				"sonnet",
				"haiku",
			];
		} else if (preset === "gemini") {
			models = ["gemini-2.5-pro", "gemini-2.5-flash"];
		}

		const deduped = Array.from(new Set(models));
		this.modelCache.set(preset, { models: deduped, fetchedAt: Date.now() });
		return deduped;
	}

	private async switchProjectContext(projectPath: string, projectId: string): Promise<void> {
		// Cleanly stop previous conductor loop before switching workspaces
		if (this.conductor.getStatus().running) {
			await this.conductor.stop();
		}

		let bundle: ProjectContextBundle;
		if (this.onProjectSwitch) {
			bundle = await this.onProjectSwitch(projectPath);
		} else {
			resetConfig();
			const projectConfig = await loadConfig({ cwd: projectPath, allowDefault: true });
			const pearls = new PearlsClient(join(projectPath, ".pearls"));
			const queue = new WorkQueue(join(projectPath, ".citadel", "queue.sqlite"));
			const formulasDir = join(projectPath, ".citadel", "formulas");
			const registry = new FormulaRegistry(formulasDir);
			const workflowEngine = new WorkflowEngine(registry, pearls);
			const worktrees = new WorktreeManager({
				repoRoot: projectPath,
				basePort: projectConfig.worktree?.basePort,
			});
			const conductor = new Conductor(
				pearls,
				queue,
				projectConfig,
				undefined,
				undefined,
				worktrees,
			);
			conductor.setSelfMcpUrl(`${this.url}/mcp`, this.token);
			bundle = {
				conductor,
				pearls,
				queue,
				workflowEngine,
				worktrees,
				formulasDir,
				brainRootDir: projectPath,
			};
		}

		if (this.eventListener) {
			this.conductor.off("event", this.eventListener);
		}
		this.conductor = bundle.conductor;
		this.pearls = bundle.pearls;
		this.queue = bundle.queue;
		this.workflowEngine = bundle.workflowEngine;
		this.worktrees = bundle.worktrees;
		this.formulasDir = bundle.formulasDir;
		this.brainRootDir = bundle.brainRootDir;
		this.goalRunner = new GoalRunner(this.pearls, this.workflowEngine);
		this.mcpHandler = new CitadelMcpHandler({
			conductor: this.conductor,
			pearls: this.pearls,
			workflowEngine: this.workflowEngine,
		});
		this.activeProjectId = projectId;
		this.projectRegistry.setLastActiveId(projectId);

		if (this.eventListener) {
			this.conductor.on("event", this.eventListener);
		}
		this.conductor.emitEvent("project:switched", { projectId, path: projectPath });
	}

	public get url(): string {
		if (!this.server) return `http://${this.host}:${this.port}`;
		return `http://${this.server.hostname}:${this.server.port}`;
	}

	public get actualPort(): number {
		return this.server?.port ?? this.port;
	}

	private isAuthorized(req: Request, url: URL): boolean {
		if (!this.token) return true;
		const authHeader = req.headers.get("authorization");
		if (authHeader === `Bearer ${this.token}`) return true;
		if (url.searchParams.get("token") === this.token) return true;
		return false;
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

		if (!this.isAuthorized(req, url)) {
			return this.json({ error: "Unauthorized" }, 401);
		}

		const path = url.pathname;
		const method = req.method;

		try {
			const response =
				(await this.handleProjectRoutes(req, path, method)) ??
				(await this.handleSystemRoutes(req, url, path, method)) ??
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

	private async handleProjectRoutes(req: Request, path: string, method: string): Promise<Response | null> {
			// GET /api/projects
			if (method === "GET" && path === "/api/projects") {
				return this.json({
					activeProjectId: this.activeProjectId,
					projects: this.projectRegistry.list(),
				});
			}

			// POST /api/projects
			if (method === "POST" && path === "/api/projects") {
				const body = (await req.json()) as { path?: string; name?: string };
				if (!body.path?.trim()) {
					return this.json({ error: "Missing required field: path" }, 400);
				}
				const project = this.projectRegistry.register(body.path.trim(), body.name);
				return this.json({ project }, 201);
			}

			// POST /api/projects/:id/select
			const selectProjectMatch = path.match(/^\/api\/projects\/([^/]+)\/select$/);
			if (method === "POST" && selectProjectMatch?.[1]) {
				const id = decodeURIComponent(selectProjectMatch[1]);
				const project = this.projectRegistry.get(id);
				if (!project) {
					return this.json({ error: `Project not found: ${id}` }, 404);
				}
				await this.switchProjectContext(project.path, project.id);
				return this.json({ activeProjectId: project.id, project });
			}

			// POST /api/projects/:id/init
			const initProjectMatch = path.match(/^\/api\/projects\/([^/]+)\/init$/);
			if (method === "POST" && initProjectMatch?.[1]) {
				const id = decodeURIComponent(initProjectMatch[1]);
				const project = this.projectRegistry.get(id);
				if (!project) {
					return this.json({ error: `Project not found: ${id}` }, 404);
				}
				const bootstrapScript = process.env.CITADEL_BOOTSTRAP_SCRIPT;
				if (bootstrapScript && existsSync(bootstrapScript)) {
					const res = spawnSync("bash", [bootstrapScript, project.path, "none"], {
						encoding: "utf-8",
					});
					if (res.status !== 0) {
						return this.json(
							{ error: (res.stderr || res.stdout || "Bootstrap failed").trim() },
							500,
						);
					}
				} else {
					await mkdir(join(project.path, ".citadel", "formulas"), { recursive: true });
					const res = spawnSync("prl", ["init"], {
						cwd: project.path,
						encoding: "utf-8",
					});
					if (res.status !== 0) {
						return this.json(
							{ error: (res.stderr || res.stdout || "prl init failed").trim() },
							500,
						);
					}
				}
				await this.switchProjectContext(project.path, project.id);
				return this.json({ initialized: true, project });
			}

			// DELETE /api/projects/:id
			const deleteProjectMatch = path.match(/^\/api\/projects\/([^/]+)$/);
			if (method === "DELETE" && deleteProjectMatch?.[1]) {
				const id = decodeURIComponent(deleteProjectMatch[1]);
				const removed = this.projectRegistry.remove(id);
				if (removed && this.activeProjectId === id) {
					if (this.conductor.getStatus().running) {
						await this.conductor.stop();
					}
					this.activeProjectId = null;
				}
				return this.json({ removed, id }, removed ? 200 : 404);
			}
			return null;
	}

	private async handleSystemRoutes(
		req: Request,
		url: URL,
		path: string,
		method: string,
	): Promise<Response | null> {
			// GET /api/config (raw .citadel/config.json preserving ${ENV_VAR} placeholders)
			if (method === "GET" && path === "/api/config") {
				const configPath = join(this.brainRootDir, ".citadel", "config.json");
				if (!existsSync(configPath)) {
					return this.json({ exists: false, path: configPath, config: null });
				}
				const raw = await readFile(configPath, "utf-8");
				return this.json({ exists: true, path: configPath, config: JSON.parse(raw) });
			}

			// PUT /api/config (validates against ConfigSchema, writes .citadel/config.json, reloads)
			if (method === "PUT" && path === "/api/config") {
				const body = (await req.json()) as { config?: Record<string, unknown> };
				if (!body.config || typeof body.config !== "object") {
					return this.json({ error: "Missing required object field: config" }, 400);
				}
				const parsed = ConfigSchema.safeParse(body.config);
				if (!parsed.success) {
					return this.json(
						{ error: "Invalid configuration", details: parsed.error.flatten() },
						400,
					);
				}
				const configPath = join(this.brainRootDir, ".citadel", "config.json");
				await mkdir(join(this.brainRootDir, ".citadel"), { recursive: true });
				await writeFile(configPath, `${JSON.stringify(body.config, null, 2)}\n`, "utf-8");
				resetConfig();
				if (this.activeProjectId) {
					await this.switchProjectContext(this.brainRootDir, this.activeProjectId);
				}
				return this.json({ saved: true, path: configPath });
			}

			// GET /api/models?preset=<acpPreset>
			if (method === "GET" && path === "/api/models") {
				const preset = url.searchParams.get("preset") || "";
				const forceRefresh = url.searchParams.get("refresh") === "1";
				const models = preset ? this.discoverModels(preset, forceRefresh) : [];
				return this.json({ preset, models });
			}

			// GET /api/health
			if (method === "GET" && path === "/api/health") {
				return this.json({
					status: "ok",
					conductor: this.conductor.getStatus(),
					checks: this.getHealthChecks(),
					timestamp: new Date().toISOString(),
				});
			}

			// POST /api/conductor/start | /stop
			if (method === "POST" && path === "/api/conductor/start") {
				if (this.activeProjectId === null && !existsSync(join(this.brainRootDir, ".pearls"))) {
					return this.json({ error: "Select or add a workspace before starting the engine." }, 400);
				}
				await this.conductor.start();
				return this.json({ status: "started", conductor: this.conductor.getStatus() });
			}
			if (method === "POST" && path === "/api/conductor/stop") {
				await this.conductor.stop();
				return this.json({ status: "stopped", conductor: this.conductor.getStatus() });
			}
			return null;
	}

	private async handlePearlRoutes(
		req: Request,
		url: URL,
		path: string,
		method: string,
	): Promise<Response | null> {
			// POST /api/pearls (Quick Task creation without requiring a formula)
			if (method === "POST" && path === "/api/pearls") {
				const body = (await req.json()) as {
					title?: string;
					description?: string;
					priority?: 0 | 1 | 2 | 3 | 4;
					labels?: string[];
					runtime?: "ai-sdk" | "acp" | "docker-sandbox";
					acpPreset?: "claude-code" | "codex" | "gemini" | "opencode" | "ollama-opencode";
					model?: string;
				};
				if (!body.title?.trim()) {
					return this.json({ error: "Missing required field: title" }, 400);
				}
				const context: Record<string, unknown> = {};
				if (body.runtime || body.acpPreset || body.model) {
					context.runtime_override = {
						runtime: body.runtime,
						acpPreset: body.acpPreset,
						model: body.model,
					};
				}
				const pearl = await this.pearls.create(body.title.trim(), {
					description: body.description?.trim() || undefined,
					priority: body.priority ?? 2,
					labels: body.labels,
					context: Object.keys(context).length > 0 ? context : undefined,
				});
				this.conductor.emitEvent("pearl:updated", { pearlId: pearl.id, pearl });
				return this.json({ pearl }, 201);
			}

			// GET /api/pearls
			if (method === "GET" && path === "/api/pearls") {
				if (!this.hasCustomPearls && !existsSync(join(this.brainRootDir, ".pearls"))) {
					return this.json({ pearls: [], tickets: [] });
				}
				const statusParam = url.searchParams.get("status");
				let pearls: Awaited<ReturnType<PearlsClient["getAll"]>>;
				if (statusParam) {
					const parsedStatus = PearlStatusSchema.safeParse(statusParam);
					if (!parsedStatus.success) {
						return this.json({ error: `Invalid status filter: ${statusParam}` }, 400);
					}
					pearls = await this.pearls.list(parsedStatus.data);
				} else {
					pearls = await this.pearls.getAll();
				}
				const tickets = this.queue.getAllTickets();
				return this.json({ pearls, tickets });
			}

			// GET /api/pearls/:id/diff
			const diffMatch = path.match(/^\/api\/pearls\/([^/]+)\/diff$/);
			if (method === "GET" && diffMatch?.[1]) {
				const id = decodeURIComponent(diffMatch[1]);
				const pearl = await this.pearls.get(id);
				const moleculeId = pearl.parent || pearl.id;
				const wt = this.worktrees?.get(moleculeId);
				const cwd = wt && wt.status === "active" && existsSync(wt.path) ? wt.path : this.brainRootDir;

				// Determine best base ref (main, master, or HEAD)
				let baseRef = "HEAD";
				for (const candidate of ["origin/main", "main", "master"]) {
					const check = spawnSync("git", ["rev-parse", "--verify", "--quiet", candidate], { cwd });
					if (check.status === 0) {
						baseRef = candidate;
						break;
					}
				}

				const rangeArgs = baseRef === "HEAD" ? ["diff", "HEAD"] : ["diff", `${baseRef}...HEAD`];
				let diffRes = spawnSync("git", rangeArgs, { cwd, encoding: "utf-8", maxBuffer: 5 * 1024 * 1024 });
				let filesRes = spawnSync("git", [...rangeArgs, "--name-only"], { cwd, encoding: "utf-8" });

				// If committed diff is empty (e.g. uncommitted working tree edits), fall back to working tree diff
				if (!diffRes.stdout?.trim()) {
					diffRes = spawnSync("git", ["diff", "HEAD"], { cwd, encoding: "utf-8", maxBuffer: 5 * 1024 * 1024 });
					filesRes = spawnSync("git", ["diff", "HEAD", "--name-only"], { cwd, encoding: "utf-8" });
				}

				const files = (filesRes.stdout || "")
					.split("\n")
					.map((f) => f.trim())
					.filter(Boolean);

				return this.json({
					pearlId: id,
					cwd,
					branch: wt?.branch || null,
					baseRef,
					files,
					diff: diffRes.stdout || "",
				});
			}

			// GET /api/pearls/:id
			const pearlDetailMatch = path.match(/^\/api\/pearls\/([^/]+)$/);
			if (method === "GET" && pearlDetailMatch?.[1]) {
				const id = decodeURIComponent(pearlDetailMatch[1]);
				const pearl = await this.pearls.get(id);
				const comments = await this.pearls.listComments(id).catch(() => []);
				const latestTicket = this.queue.getLatestTicket(id);
				const activeTicket = this.queue.getActiveTicket(id);
				return this.json({ pearl, comments, latestTicket, activeTicket });
			}

			// POST /api/pearls/:id/transition
			const transitionMatch = path.match(/^\/api\/pearls\/([^/]+)\/transition$/);
			if (method === "POST" && transitionMatch?.[1]) {
				const id = decodeURIComponent(transitionMatch[1]);
				const body = (await req.json()) as {
					status: PearlStatus;
					acceptance_test?: string;
					labels?: string[];
				};
				const parsedStatus = PearlStatusSchema.safeParse(body.status);
				if (!parsedStatus.success) {
					return this.json({ error: `Invalid target status: ${body.status}` }, 400);
				}
				const updated = await this.pearls.update(id, {
					status: parsedStatus.data,
					acceptance_test: body.acceptance_test,
					labels: body.labels,
				});
				this.conductor.emitEvent("pearl:updated", { pearlId: id, pearl: updated });
				return this.json({ pearl: updated });
			}

			// POST /api/pearls/:id/decision
			const decisionMatch = path.match(/^\/api\/pearls\/([^/]+)\/decision$/);
			if (method === "POST" && decisionMatch?.[1]) {
				const id = decodeURIComponent(decisionMatch[1]);
				const body = (await req.json()) as {
					optionId?: string;
					freeText?: string;
					resolvedBy?: string;
					recordAdr?: boolean;
				};
				const current = await this.pearls.get(id);
				const resolution = {
					option_id: body.optionId,
					free_text: body.freeText,
					resolved_by: body.resolvedBy || "human",
					resolved_at: new Date().toISOString(),
					record_adr: body.recordAdr === true,
				};
				const existingContext = current.context || {};
				const history = Array.isArray(existingContext.decisions)
					? [...(existingContext.decisions as unknown[]), resolution]
					: [resolution];

				const updated = await this.pearls.update(id, {
					status: "open",
					context: {
						...existingContext,
						last_decision: resolution,
						decisions: history,
					},
					// @ts-expect-error remove_labels is supported by PearlsClient.update
					remove_labels: ["hitl", "escalation", "needs_human"],
				});
				await this.pearls.addComment(
					id,
					`Decision resolved by ${resolution.resolved_by}: ${body.optionId || body.freeText || "(empty)"}`,
				);

				if (body.recordAdr) {
					const pending = existingContext.pending_decision as
						| { question?: string; context_refs?: string[] }
						| undefined;
					const brain = new BrainIndex(this.brainRootDir);
					try {
						brain.recordDecision({
							title: current.title,
							question: pending?.question || current.title,
							chosenOption: body.optionId || body.freeText || "(custom)",
							resolvedBy: resolution.resolved_by,
							pearlId: id,
							paths: pending?.context_refs || [],
						});
					} finally {
						brain.close();
					}
				}

				this.conductor.emitEvent("decision:resolved", { pearlId: id, resolution });
				this.conductor.emitEvent("pearl:updated", { pearlId: id, pearl: updated });
				return this.json({ pearl: updated, resolution });
			}

			// POST /api/pearls/:id/followup
			const followupMatch = path.match(/^\/api\/pearls\/([^/]+)\/followup$/);
			if (method === "POST" && followupMatch?.[1]) {
				const id = decodeURIComponent(followupMatch[1]);
				const body = (await req.json()) as { message?: string; author?: string };
				const message = body.message?.trim();
				if (!message) {
					return this.json({ error: "Missing required field: message" }, 400);
				}
				const current = await this.pearls.get(id);
				const author = body.author || "human";
				const existingContext = current.context || {};
				const followUps = Array.isArray(existingContext.follow_ups)
					? [...(existingContext.follow_ups as unknown[])]
					: [];
				followUps.push({ author, message, created_at: new Date().toISOString() });

				const updated = await this.pearls.update(id, {
					status: "open",
					context: {
						...existingContext,
						follow_up_message: message,
						follow_ups: followUps,
					},
				});
				await this.pearls.addComment(id, `[Follow-up from ${author}] ${message}`);
				this.conductor.emitEvent("pearl:updated", { pearlId: id, pearl: updated });
				return this.json({ pearl: updated });
			}

			// POST /api/pearls/:id/reset
			const resetMatch = path.match(/^\/api\/pearls\/([^/]+)\/reset$/);
			if (method === "POST" && resetMatch?.[1]) {
				const id = decodeURIComponent(resetMatch[1]);
				this.queue.resetPearl(id);
				const updated = await this.pearls.update(id, { status: "open" });
				this.conductor.emitEvent("pearl:updated", { pearlId: id, pearl: updated });
				return this.json({ pearl: updated, reset: true });
			}
			return null;
	}

	private async handleWorkflowRoutes(
		req: Request,
		path: string,
		method: string,
	): Promise<Response | null> {
			// GET /api/goals
			if (method === "GET" && path === "/api/goals") {
				const goals = await this.goalRunner.listGoals();
				return this.json({ goals });
			}

			// POST /api/goals
			if (method === "POST" && path === "/api/goals") {
				const body = (await req.json()) as CreateGoalRequest;
				const created = await this.goalRunner.createGoal(body);
				this.conductor.emitEvent("pearl:updated", { pearlId: created.goalId });
				return this.json(created, 201);
			}

			// POST /api/molecules
			if (method === "POST" && path === "/api/molecules") {
				const body = (await req.json()) as {
					formula: string;
					vars?: Record<string, string>;
					parentContextId?: string;
					runtime?: "ai-sdk" | "acp" | "docker-sandbox";
					acpPreset?: "claude-code" | "codex" | "gemini" | "opencode" | "ollama-opencode";
					model?: string;
				};
				if (!body.formula) {
					return this.json({ error: "Missing required field: formula" }, 400);
				}
				await this.workflowEngine.init();
				const moleculeId = await this.workflowEngine.instantiateFormula(
					body.formula,
					body.vars || {},
					body.parentContextId,
				);

				if (body.runtime || body.acpPreset || body.model) {
					const override = {
						runtime: body.runtime,
						acpPreset: body.acpPreset,
						model: body.model,
					};
					const allPearls = await this.pearls.getAll();
					const targets = allPearls.filter(
						(p) => p.id === moleculeId || p.parent === moleculeId,
					);
					for (const p of targets) {
						await this.pearls.update(p.id, {
							context: {
								...(p.context || {}),
								runtime_override: override,
							},
						});
					}
				}

				this.conductor.emitEvent("pearl:updated", { pearlId: moleculeId, formula: body.formula });
				return this.json({ moleculeId }, 201);
			}
			return null;
	}

	private async handleBrainAndFormulaRoutes(
		req: Request,
		path: string,
		method: string,
	): Promise<Response | null> {
			// GET /api/brain
			if (method === "GET" && path === "/api/brain") {
				const brain = new BrainIndex(this.brainRootDir);
				try {
					return this.json({ entries: brain.listEntries() });
				} finally {
					brain.close();
				}
			}

			// PUT /api/brain/:kind/:slug
			const brainMatch = path.match(/^\/api\/brain\/(concepts|decisions)\/([^/]+)$/);
			if (method === "PUT" && brainMatch?.[1] && brainMatch[2]) {
				const kind = brainMatch[1] as BrainKind;
				const slug = decodeURIComponent(brainMatch[2]);
				if (!FORMULA_NAME_REGEX.test(slug)) {
					return this.json({ error: "Invalid brain slug" }, 400);
				}
				const body = (await req.json()) as { content: string };
				if (typeof body.content !== "string") {
					return this.json({ error: "Missing required string field: content" }, 400);
				}
				const brain = new BrainIndex(this.brainRootDir);
				try {
					brain.writeEntry(kind, slug, body.content);
					return this.json({ kind, slug, saved: true });
				} finally {
					brain.close();
				}
			}

			// GET /api/worktrees
			if (method === "GET" && path === "/api/worktrees") {
				return this.json({ worktrees: this.worktrees ? this.worktrees.list() : [] });
			}

			// GET /api/formulas (3-tier layered: builtin -> user -> project)
			if (method === "GET" && path === "/api/formulas") {
				const byName = new Map<
					string,
					{ name: string; content: string; source: "builtin" | "user" | "project" }
				>();
				const layers = new FormulaRegistry(this.formulasDir).getSearchLayers();
				for (const layer of layers) {
					const files = await readdir(layer.dir);
					for (const file of files) {
						if (!file.endsWith(".toml")) continue;
						const name = file.replace(/\.toml$/, "");
						const content = await readFile(join(layer.dir, file), "utf-8");
						byName.set(name, { name, content, source: layer.source });
					}
				}
				const formulas = Array.from(byName.values()).sort((a, b) =>
					a.name.localeCompare(b.name),
				);
				return this.json({ formulas });
			}

			// PUT /api/formulas/:name
			const formulaMatch = path.match(/^\/api\/formulas\/([^/]+)$/);
			if (method === "PUT" && formulaMatch?.[1]) {
				const name = decodeURIComponent(formulaMatch[1]);
				if (!FORMULA_NAME_REGEX.test(name)) {
					return this.json({ error: "Invalid formula name (alphanumeric, -, _ only)" }, 400);
				}
				const body = (await req.json()) as { content: string };
				if (typeof body.content !== "string") {
					return this.json({ error: "Missing required string field: content" }, 400);
				}
				await mkdir(this.formulasDir, { recursive: true });
				const filePath = join(this.formulasDir, `${name}.toml`);
				await writeFile(filePath, body.content, "utf-8");
				await getFormulaRegistry().loadAll?.().catch(() => {});
				return this.json({ name, saved: true });
			}

			return null;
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
		};
		this.conductor.on("event", this.eventListener);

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
					if (server.upgrade(req, { data: { subscribedPearlId } })) {
						return undefined;
					}
					return new Response("WebSocket upgrade failed", { status: 400 });
				}

				if (url.pathname === "/mcp" && req.method === "POST") {
					if (!this.isAuthorized(req, url)) {
						return this.json({ error: "Unauthorized" }, 401);
					}
					return (async () => {
						try {
							const body = (await req.json()) as {
								jsonrpc: "2.0";
								id?: string | number | null;
								method: string;
								params?: Record<string, unknown>;
							};
							const response = await this.mcpHandler.handle(body);
							return this.json(response);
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
					this.clients.delete(ws);
				},
				message: (ws, message) => {
					try {
						const parsed = JSON.parse(String(message)) as { subscribePearlId?: string | null };
						if ("subscribePearlId" in parsed) {
							ws.data = {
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
