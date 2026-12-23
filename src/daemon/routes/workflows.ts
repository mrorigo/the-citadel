import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BrainIndex, type BrainKind } from "../../core/brain";
import { FormulaRegistry, getFormulaRegistry } from "../../core/formula";
import type { PearlsClient } from "../../core/pearls";
import type { Conductor } from "../../services/conductor";
import type { CreateGoalRequest, GoalRunner } from "../../services/goal-runner";
import type { WorkflowEngine } from "../../services/workflow-engine";
import type { WorktreeManager } from "../../services/worktree-manager";

const FORMULA_NAME_REGEX = /^[a-zA-Z0-9_-]+$/;

export interface WorkflowRouteContext {
	goalRunner: GoalRunner;
	workflowEngine: WorkflowEngine;
	pearls: PearlsClient;
	conductor: Conductor;
	worktrees?: WorktreeManager;
	brainRootDir: string;
	formulasDir: string;
	json: (data: unknown, status?: number) => Response;
}

export async function handleWorkflowRoutes(
	ctx: WorkflowRouteContext,
	req: Request,
	path: string,
	method: string,
): Promise<Response | null> {
	if (method === "GET" && path === "/api/goals") {
		const goals = await ctx.goalRunner.listGoals();
		return ctx.json({ goals });
	}

	if (method === "POST" && path === "/api/goals") {
		const body = (await req.json()) as CreateGoalRequest;
		const created = await ctx.goalRunner.createGoal(body);
		ctx.conductor.emitEvent("pearl:updated", { pearlId: created.goalId });
		return ctx.json(created, 201);
	}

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
			return ctx.json({ error: "Missing required field: formula" }, 400);
		}
		await ctx.workflowEngine.init();
		const moleculeId = await ctx.workflowEngine.instantiateFormula(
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
			const allPearls = await ctx.pearls.getAll();
			const targets = allPearls.filter((p) => p.id === moleculeId || p.parent === moleculeId);
			for (const p of targets) {
				await ctx.pearls.update(p.id, {
					context: {
						...(p.context || {}),
						runtime_override: override,
					},
				});
			}
		}

		ctx.conductor.emitEvent("pearl:updated", { pearlId: moleculeId, formula: body.formula });
		return ctx.json({ moleculeId }, 201);
	}
	return null;
}

export async function handleBrainAndFormulaRoutes(
	ctx: WorkflowRouteContext,
	req: Request,
	path: string,
	method: string,
): Promise<Response | null> {
	if (method === "GET" && path === "/api/brain") {
		const brain = new BrainIndex(ctx.brainRootDir);
		try {
			return ctx.json({ entries: brain.listEntries() });
		} finally {
			brain.close();
		}
	}

	const brainMatch = path.match(/^\/api\/brain\/(concepts|decisions)\/([^/]+)$/);
	if (method === "PUT" && brainMatch?.[1] && brainMatch[2]) {
		const kind = brainMatch[1] as BrainKind;
		const slug = decodeURIComponent(brainMatch[2]);
		if (!FORMULA_NAME_REGEX.test(slug)) {
			return ctx.json({ error: "Invalid brain slug" }, 400);
		}
		const body = (await req.json()) as { content: string };
		if (typeof body.content !== "string") {
			return ctx.json({ error: "Missing required string field: content" }, 400);
		}
		const brain = new BrainIndex(ctx.brainRootDir);
		try {
			brain.writeEntry(kind, slug, body.content);
			return ctx.json({ kind, slug, saved: true });
		} finally {
			brain.close();
		}
	}

	if (method === "GET" && path === "/api/worktrees") {
		return ctx.json({ worktrees: ctx.worktrees ? ctx.worktrees.list() : [] });
	}

	if (method === "POST" && path === "/api/worktrees/prune") {
		if (!ctx.worktrees) {
			return ctx.json({ pruned: [], skipped: [] });
		}
		const result = ctx.worktrees.pruneMerged();
		for (const moleculeId of result.pruned) {
			ctx.conductor.emitEvent("worktree:cleaned", { moleculeId });
		}
		return ctx.json(result);
	}

	const deleteWorktreeMatch = path.match(/^\/api\/worktrees\/([^/]+)$/);
	if (method === "DELETE" && deleteWorktreeMatch?.[1]) {
		const moleculeId = decodeURIComponent(deleteWorktreeMatch[1]);
		const cleaned = ctx.worktrees ? ctx.worktrees.cleanup(moleculeId) : false;
		if (cleaned) {
			ctx.conductor.emitEvent("worktree:cleaned", { moleculeId });
		}
		return ctx.json({ cleaned, moleculeId }, cleaned ? 200 : 404);
	}

	if (method === "GET" && path === "/api/formulas") {
		const byName = new Map<
			string,
			{ name: string; content: string; source: "builtin" | "user" | "project" }
		>();
		const layers = new FormulaRegistry(ctx.formulasDir).getSearchLayers();
		for (const layer of layers) {
			const files = await readdir(layer.dir);
			for (const file of files) {
				if (!file.endsWith(".toml")) continue;
				const name = file.replace(/\.toml$/, "");
				const content = await readFile(join(layer.dir, file), "utf-8");
				byName.set(name, { name, content, source: layer.source });
			}
		}
		const formulas = Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
		return ctx.json({ formulas });
	}

	const formulaMatch = path.match(/^\/api\/formulas\/([^/]+)$/);
	if (method === "PUT" && formulaMatch?.[1]) {
		const name = decodeURIComponent(formulaMatch[1]);
		if (!FORMULA_NAME_REGEX.test(name)) {
			return ctx.json({ error: "Invalid formula name (alphanumeric, -, _ only)" }, 400);
		}
		const body = (await req.json()) as { content: string };
		if (typeof body.content !== "string") {
			return ctx.json({ error: "Missing required string field: content" }, 400);
		}
		await mkdir(ctx.formulasDir, { recursive: true });
		const filePath = join(ctx.formulasDir, `${name}.toml`);
		await writeFile(filePath, body.content, "utf-8");
		await getFormulaRegistry().loadAll?.().catch(() => {});
		return ctx.json({ name, saved: true });
	}

	return null;
}
