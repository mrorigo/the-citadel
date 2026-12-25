import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resetConfig } from "../../config";
import { ConfigSchema } from "../../config/schema";
import type { ProjectRegistry } from "../../core/projects";
import type { Conductor } from "../../services/conductor";
import type { WorkspaceManager } from "../workspace-manager";

export interface ProjectRouteContext {
	projectRegistry: ProjectRegistry;
	workspaceManager?: WorkspaceManager;
	conductor: Conductor;
	getActiveProjectId: () => string | null;
	setActiveProjectId: (id: string | null) => void;
	getBrainRootDir: () => string;
	switchProjectContext: (projectPath: string, projectId: string) => Promise<void>;
	discoverModels: (preset: string, forceRefresh?: boolean) => string[];
	getHealthChecks: () => Record<string, unknown>;
	json: (data: unknown, status?: number) => Response;
}

export async function handleProjectRoutes(
	ctx: ProjectRouteContext,
	req: Request,
	path: string,
	method: string,
): Promise<Response | null> {
	if (method === "GET" && path === "/api/projects") {
		const summaries = ctx.workspaceManager
			? await ctx.workspaceManager.listSummaries()
			: undefined;
		return ctx.json({
			activeProjectId: ctx.getActiveProjectId(),
			projects: ctx.projectRegistry.list(),
			summaries,
		});
	}

	const startProjectMatch = path.match(/^\/api\/projects\/([^/]+)\/start$/);
	if (method === "POST" && startProjectMatch?.[1] && ctx.workspaceManager) {
		const id = decodeURIComponent(startProjectMatch[1]);
		const ws = await ctx.workspaceManager.startWorkspace(id);
		return ctx.json({ projectId: id, running: ws.conductor.getStatus().running });
	}

	const stopProjectMatch = path.match(/^\/api\/projects\/([^/]+)\/stop$/);
	if (method === "POST" && stopProjectMatch?.[1] && ctx.workspaceManager) {
		const id = decodeURIComponent(stopProjectMatch[1]);
		await ctx.workspaceManager.stopWorkspace(id);
		return ctx.json({ projectId: id, running: false });
	}

	if (method === "POST" && path === "/api/projects") {
		const body = (await req.json()) as { path?: string; name?: string };
		if (!body.path?.trim()) {
			return ctx.json({ error: "Missing required field: path" }, 400);
		}
		const project = ctx.projectRegistry.register(body.path.trim(), body.name);
		return ctx.json({ project }, 201);
	}

	const selectProjectMatch = path.match(/^\/api\/projects\/([^/]+)\/select$/);
	if (method === "POST" && selectProjectMatch?.[1]) {
		const id = decodeURIComponent(selectProjectMatch[1]);
		const project = ctx.projectRegistry.get(id);
		if (!project) {
			return ctx.json({ error: `Project not found: ${id}` }, 404);
		}
		await ctx.switchProjectContext(project.path, project.id);
		return ctx.json({ activeProjectId: project.id, project });
	}

	const initProjectMatch = path.match(/^\/api\/projects\/([^/]+)\/init$/);
	if (method === "POST" && initProjectMatch?.[1]) {
		const id = decodeURIComponent(initProjectMatch[1]);
		const project = ctx.projectRegistry.get(id);
		if (!project) {
			return ctx.json({ error: `Project not found: ${id}` }, 404);
		}
		const bootstrapScript = process.env.CITADEL_BOOTSTRAP_SCRIPT;
		if (bootstrapScript && existsSync(bootstrapScript)) {
			const res = spawnSync("bash", [bootstrapScript, project.path, "none"], {
				encoding: "utf-8",
			});
			if (res.status !== 0) {
				return ctx.json(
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
				return ctx.json(
					{ error: (res.stderr || res.stdout || "prl init failed").trim() },
					500,
				);
			}
		}
		await ctx.switchProjectContext(project.path, project.id);
		return ctx.json({ initialized: true, project });
	}

	const deleteProjectMatch = path.match(/^\/api\/projects\/([^/]+)$/);
	if (method === "DELETE" && deleteProjectMatch?.[1]) {
		const id = decodeURIComponent(deleteProjectMatch[1]);
		const removed = ctx.projectRegistry.remove(id);
		if (removed) {
			await ctx.workspaceManager?.unloadWorkspace(id);
			if (ctx.getActiveProjectId() === id) {
				if (ctx.conductor.getStatus().running) {
					await ctx.conductor.stop();
				}
				ctx.setActiveProjectId(null);
			}
		}
		return ctx.json({ removed, id }, removed ? 200 : 404);
	}
	return null;
}

export async function handleSystemRoutes(
	ctx: ProjectRouteContext,
	req: Request,
	url: URL,
	path: string,
	method: string,
): Promise<Response | null> {
	const brainRootDir = ctx.getBrainRootDir();

	if (method === "GET" && path === "/api/config") {
		const configPath = join(brainRootDir, ".citadel", "config.json");
		if (!existsSync(configPath)) {
			return ctx.json({ exists: false, path: configPath, config: null });
		}
		const raw = await readFile(configPath, "utf-8");
		return ctx.json({ exists: true, path: configPath, config: JSON.parse(raw) });
	}

	if (method === "PUT" && path === "/api/config") {
		const body = (await req.json()) as { config?: Record<string, unknown> };
		if (!body.config || typeof body.config !== "object") {
			return ctx.json({ error: "Missing required object field: config" }, 400);
		}
		const parsed = ConfigSchema.safeParse(body.config);
		if (!parsed.success) {
			return ctx.json({ error: "Invalid configuration", details: parsed.error.flatten() }, 400);
		}
		const configPath = join(brainRootDir, ".citadel", "config.json");
		await mkdir(join(brainRootDir, ".citadel"), { recursive: true });
		await writeFile(configPath, `${JSON.stringify(body.config, null, 2)}\n`, "utf-8");
		resetConfig();
		const activeProjectId = ctx.getActiveProjectId();
		if (activeProjectId) {
			await ctx.workspaceManager?.unloadWorkspace(activeProjectId);
			await ctx.switchProjectContext(brainRootDir, activeProjectId);
		}
		return ctx.json({ saved: true, path: configPath });
	}

	if (method === "GET" && path === "/api/models") {
		const preset = url.searchParams.get("preset") || "";
		const forceRefresh = url.searchParams.get("refresh") === "1";
		const models = preset ? ctx.discoverModels(preset, forceRefresh) : [];
		return ctx.json({ preset, models });
	}

	if (method === "GET" && path === "/api/health") {
		return ctx.json({
			status: "ok",
			conductor: ctx.conductor.getStatus(),
			checks: ctx.getHealthChecks(),
			timestamp: new Date().toISOString(),
		});
	}

	if (method === "POST" && path === "/api/conductor/start") {
		if (ctx.getActiveProjectId() === null && !existsSync(join(brainRootDir, ".pearls"))) {
			return ctx.json({ error: "Select or add a workspace before starting the engine." }, 400);
		}
		await ctx.conductor.start();
		return ctx.json({ status: "started", conductor: ctx.conductor.getStatus() });
	}
	if (method === "POST" && path === "/api/conductor/stop") {
		await ctx.conductor.stop();
		return ctx.json({ status: "stopped", conductor: ctx.conductor.getStatus() });
	}
	return null;
}
