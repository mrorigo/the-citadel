import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resetConfig } from "../../config";
import { ConfigSchema } from "../../config/schema";
import { AUTONOMY_PRESETS, type AutonomyPresetName } from "../../core/autonomy";
import type { ProjectRegistry } from "../../core/projects";
import type { Conductor } from "../../services/conductor";
import { detectBestStarterConfig } from "../../services/doctor";
import type { WorkspaceManager } from "../workspace-manager";

interface OnboardingInitOptions {
	agentPreset?: "claude-code" | "codex" | "opencode" | "gemini" | "ollama" | "anthropic" | "openai";
	model?: string;
	autonomyPreset?: AutonomyPresetName;
	worktreeEnabled?: boolean;
}

const CITADEL_GITIGNORE_ENTRIES = [
	".citadel/*.sqlite*",
	".citadel/**/*.sqlite*",
	".citadel/worktrees/",
	".citadel/tool-results/",
	".citadel/sessions/",
	".env.worktree",
];

async function ensureCitadelGitignore(projectPath: string): Promise<void> {
	const gitignorePath = join(projectPath, ".gitignore");
	const existing = existsSync(gitignorePath) ? await readFile(gitignorePath, "utf-8") : "";
	const existingLines = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
	const missing = CITADEL_GITIGNORE_ENTRIES.filter((entry) => !existingLines.has(entry));
	if (missing.length === 0) return;

	const header = existing.includes("# Sisyphus Prime / The Citadel")
		? ""
		: `${existing.trim().length > 0 ? "\n\n" : ""}# Sisyphus Prime / The Citadel\n`;
	const prefix = header || (existing.endsWith("\n") ? "" : "\n");
	await writeFile(gitignorePath, `${existing}${prefix}${missing.join("\n")}\n`, "utf-8");
}

function ensureGitRepo(projectPath: string): void {
	if (!existsSync(join(projectPath, ".git"))) {
		const initRes = spawnSync("git", ["init", "-b", "main"], {
			cwd: projectPath,
			encoding: "utf-8",
		});
		if (initRes.status !== 0) {
			spawnSync("git", ["init"], { cwd: projectPath, encoding: "utf-8" });
		}
	}
}

function ensureInitialCommit(projectPath: string): void {
	ensureGitRepo(projectPath);

	const headCheck = spawnSync("git", ["rev-parse", "--verify", "--quiet", "HEAD"], {
		cwd: projectPath,
	});
	if (headCheck.status !== 0) {
		// Stage starter files and scaffolding (SPEC.md, .gitignore, AGENTS.md, .citadel/config.json, .pearls/)
		// so worktrees branched from HEAD inherit them cleanly.
		spawnSync("git", ["add", "-A"], { cwd: projectPath, encoding: "utf-8" });
		const commitRes = spawnSync(
			"git",
			["commit", "--allow-empty", "-m", "chore: initial commit"],
			{
				cwd: projectPath,
				encoding: "utf-8",
			},
		);
		if (commitRes.status !== 0) {
			spawnSync(
				"git",
				[
					"-c",
					"user.name=Sisyphus",
					"-c",
					"user.email=sisyphus@local",
					"commit",
					"--allow-empty",
					"-m",
					"chore: initial commit",
				],
				{ cwd: projectPath, encoding: "utf-8" },
			);
		}
	}
}

async function buildOnboardingConfig(opts: OnboardingInitOptions): Promise<Record<string, unknown>> {
	const starter = await detectBestStarterConfig();
	const cfg = structuredClone(starter.config) as Record<string, any>;

	if (opts.agentPreset) {
		const preset = opts.agentPreset;
		const isAcp =
			preset === "claude-code" ||
			preset === "codex" ||
			preset === "opencode" ||
			preset === "gemini";
		const provider =
			preset === "codex" || preset === "openai"
				? "openai"
				: preset === "ollama"
					? "ollama"
					: "anthropic";
		const defaultModel =
			opts.model?.trim() ||
			(preset === "claude-code" || preset === "anthropic"
				? "claude-sonnet-5-5"
				: preset === "codex"
					? "gpt-6-luna"
					: preset === "openai"
						? "gpt-4o"
						: preset === "opencode"
							? "opencode/big-pickle"
							: preset === "gemini"
								? "gemini-2.5-pro"
								: "llama3:8b");

		cfg.providers = cfg.providers || {};
		if (provider === "anthropic" && !cfg.providers.anthropic) {
			cfg.providers.anthropic = { apiKey: "${ANTHROPIC_API_KEY}" };
		} else if (provider === "openai" && !cfg.providers.openai) {
			cfg.providers.openai = { apiKey: "${OPENAI_API_KEY}" };
		} else if (provider === "ollama" && !cfg.providers.ollama) {
			cfg.providers.ollama = { baseURL: "http://127.0.0.1:11434/v1", apiKey: "ollama" };
		}

		const workerRuntime = isAcp ? "acp" : "ai-sdk";
		cfg.agents = {
			worker: {
				provider,
				model: defaultModel,
				runtime: workerRuntime,
				...(isAcp ? { acpPreset: preset } : {}),
				effort: "medium",
				minWorkers: 1,
				maxWorkers: 3,
				maxRetries: 3,
			},
			gatekeeper: {
				provider,
				model: defaultModel,
				runtime: workerRuntime,
				...(isAcp ? { acpPreset: preset } : {}),
				effort: "medium",
				minWorkers: 1,
				maxWorkers: 1,
			},
			integrator: {
				provider,
				model: defaultModel,
				runtime: workerRuntime,
				...(isAcp ? { acpPreset: preset } : {}),
				effort: "medium",
				minWorkers: 0,
				maxWorkers: 1,
				maxRetries: 2,
			},
			architect: {
				provider,
				model: defaultModel,
				kind: "worker",
				readOnly: true,
				runtime: workerRuntime,
				...(isAcp ? { acpPreset: preset } : {}),
				effort: "high",
				minWorkers: 0,
				maxWorkers: 1,
				maxRetries: 2,
			},
		};
	}

	if (opts.autonomyPreset && AUTONOMY_PRESETS[opts.autonomyPreset]) {
		cfg.autonomy = {
			preset: opts.autonomyPreset,
			...AUTONOMY_PRESETS[opts.autonomyPreset].policy,
		};
	}

	if (typeof opts.worktreeEnabled === "boolean") {
		cfg.worktree = { ...(cfg.worktree || {}), enabled: opts.worktreeEnabled };
	} else if (!cfg.worktree) {
		cfg.worktree = { enabled: true };
	}

	return cfg;
}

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
		const body = (await req.json().catch(() => ({}))) as OnboardingInitOptions;
		const hasCustomChoices = Boolean(
			body.agentPreset || body.autonomyPreset || typeof body.worktreeEnabled === "boolean",
		);
		const bootstrapScript = process.env.CITADEL_BOOTSTRAP_SCRIPT;

		if (bootstrapScript && existsSync(bootstrapScript) && !hasCustomChoices) {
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
			await ensureCitadelGitignore(project.path);
			ensureGitRepo(project.path);
			await mkdir(join(project.path, ".citadel", "formulas"), { recursive: true });
			if (!existsSync(join(project.path, ".pearls"))) {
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

			const configPath = join(project.path, ".citadel", "config.json");
			if (!existsSync(configPath) || hasCustomChoices) {
				const cfg = await buildOnboardingConfig(body);
				await writeFile(configPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf-8");
			}

			const agentsMdPath = join(project.path, "AGENTS.md");
			if (!existsSync(agentsMdPath)) {
				await writeFile(
					agentsMdPath,
					`# Project Guidelines\n\n- Keep changes small, atomic, and well-tested.\n- Run project tests and typechecks before calling \`submit_work\`.\n`,
					"utf-8",
				);
			}

			ensureInitialCommit(project.path);
		}

		resetConfig();
		await ctx.workspaceManager?.unloadWorkspace(project.id);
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

	if (method === "POST" && path === "/api/onboarding/smoke-test") {
		const checks: Array<{
			id: string;
			label: string;
			status: "pass" | "warn" | "fail";
			detail: string;
		}> = [];

		// 1. Git repo + at least one commit
		const gitHead = spawnSync("git", ["rev-parse", "--short", "HEAD"], {
			cwd: brainRootDir,
			encoding: "utf-8",
		});
		checks.push(
			gitHead.status === 0
				? { id: "git", label: "Git repository", status: "pass", detail: `HEAD at ${gitHead.stdout.trim()}` }
				: {
						id: "git",
						label: "Git repository",
						status: "fail",
						detail: "Not a Git repo or no commits yet (run git init && git commit)",
					},
		);

		// 2. Pearls CLI & ledger
		const prlVer = spawnSync("prl", ["--version"], { cwd: brainRootDir, encoding: "utf-8" });
		const hasPearlsDir = existsSync(join(brainRootDir, ".pearls"));
		checks.push(
			prlVer.status === 0 && hasPearlsDir
				? { id: "pearls", label: "Pearls ledger (prl)", status: "pass", detail: prlVer.stdout.trim() || "Initialized" }
				: {
						id: "pearls",
						label: "Pearls ledger (prl)",
						status: "fail",
						detail: prlVer.status !== 0 ? "prl binary not found on PATH" : ".pearls/ not initialized",
					},
		);

		// 3. Config schema validation
		const configPath = join(brainRootDir, ".citadel", "config.json");
		let parsedConfig: ReturnType<typeof ConfigSchema.safeParse> | null = null;
		if (!existsSync(configPath)) {
			checks.push({
				id: "config",
				label: "Citadel configuration",
				status: "fail",
				detail: ".citadel/config.json not found",
			});
		} else {
			try {
				const raw = JSON.parse(await readFile(configPath, "utf-8"));
				parsedConfig = ConfigSchema.safeParse(raw);
				checks.push(
					parsedConfig.success
						? {
								id: "config",
								label: "Citadel configuration",
								status: "pass",
								detail: `${Object.keys(parsedConfig.data.agents).length} agent roles configured`,
							}
						: {
								id: "config",
								label: "Citadel configuration",
								status: "fail",
								detail: "Schema validation failed",
							},
				);
			} catch (err) {
				checks.push({
					id: "config",
					label: "Citadel configuration",
					status: "fail",
					detail: err instanceof Error ? err.message : "Invalid JSON",
				});
			}
		}

		// 4. Git worktree support
		const wtList = spawnSync("git", ["worktree", "list"], { cwd: brainRootDir, encoding: "utf-8" });
		checks.push(
			wtList.status === 0
				? {
						id: "worktree",
						label: "Git worktree isolation",
						status: "pass",
						detail: `${(wtList.stdout || "").trim().split("\n").filter(Boolean).length} worktree(s) detected`,
					}
				: {
						id: "worktree",
						label: "Git worktree isolation",
						status: "warn",
						detail: "git worktree list returned an error",
					},
		);

		// 5. Primary worker runtime readiness
		const worker = parsedConfig?.success ? parsedConfig.data.agents.worker : undefined;
		if (worker?.runtime === "acp" && worker.acpPreset) {
			const binMap: Record<string, string> = {
				"claude-code": "claude",
				codex: "codex",
				opencode: "opencode",
				gemini: "gemini",
				"ollama-opencode": "ollama",
			};
			const bin = binMap[worker.acpPreset] || worker.acpPreset;
			const hasBin = spawnSync("which", [bin], { stdio: "ignore" }).status === 0;
			checks.push(
				hasBin
					? { id: "runtime", label: `Agent runtime (${worker.acpPreset})`, status: "pass", detail: `${bin} CLI available` }
					: { id: "runtime", label: `Agent runtime (${worker.acpPreset})`, status: "warn", detail: `${bin} CLI not found on PATH` },
			);
		} else if (worker) {
			checks.push({
				id: "runtime",
				label: `Agent runtime (${worker.provider})`,
				status: "pass",
				detail: `${worker.runtime || "ai-sdk"} · ${worker.model}`,
			});
		}

		const ok = checks.every((c) => c.status !== "fail");
		return ctx.json({ ok, checks });
	}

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
		let conductorStatus: Record<string, unknown>;
		try {
			conductorStatus = ctx.conductor.getStatus() as unknown as Record<string, unknown>;
		} catch (err) {
			conductorStatus = {
				running: false,
				activeWorkers: 0,
				activeRuns: 0,
				queue: { pending: 0, running: 0, completed: 0, failed: 0 },
				degraded: true,
				error: err instanceof Error ? err.message : String(err),
			};
		}
		return ctx.json({
			status: "ok",
			conductor: conductorStatus,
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
