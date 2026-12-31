import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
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

export interface NormalizedTicketProof {
	kind: "command" | "file" | "pr" | "manual";
	label: string;
	command?: string;
	path?: string;
	required: boolean;
}

/**
 * Normalizes architect-emitted `proofs` in any of three shapes:
 * - Array of strings (`["cargo test"]`)
 * - Array of objects (`[{ kind, label, command, required }]`)
 * - Key-value command map (`{ test: "cargo test", lint: "cargo clippy" }`)
 * Falls back to Goal `commands` map if no explicit proofs were emitted.
 */
export function normalizeTicketProofs(
	rawProofs: unknown,
	fallbackCommands?: Record<string, unknown>,
): NormalizedTicketProof[] | undefined {
	if (Array.isArray(rawProofs) && rawProofs.length > 0) {
		return rawProofs
			.map((p: any): NormalizedTicketProof | null => {
				if (typeof p === "string") {
					const cmd = p.trim();
					return cmd ? { kind: "command", label: cmd, command: cmd, required: true } : null;
				}
				if (p && typeof p === "object") {
					const cmd = typeof p.command === "string" ? p.command.trim() : undefined;
					const path = typeof p.path === "string" ? p.path.trim() : undefined;
					const label = String(p.label || cmd || path || "check").trim();
					return {
						kind: (p.kind || "command") as "command" | "file" | "pr" | "manual",
						label,
						...(cmd ? { command: cmd } : {}),
						...(path ? { path } : {}),
						required: p.required !== false,
					};
				}
				return null;
			})
			.filter((x): x is NormalizedTicketProof => x !== null);
	}

	if (rawProofs && typeof rawProofs === "object" && !Array.isArray(rawProofs)) {
		const mapped = Object.entries(rawProofs as Record<string, unknown>)
			.filter(([, v]) => typeof v === "string" && v.trim().length > 0)
			.map(([k, v]) => ({
				kind: "command" as const,
				label: k.trim(),
				command: String(v).trim(),
				required: true,
			}));
		if (mapped.length > 0) return mapped;
	}

	if (fallbackCommands && typeof fallbackCommands === "object") {
		const mapped = Object.entries(fallbackCommands)
			.filter(([, v]) => typeof v === "string" && v.trim().length > 0)
			.map(([k, v]) => ({
				kind: "command" as const,
				label: k.trim(),
				command: String(v).trim(),
				required: true,
			}));
		if (mapped.length > 0) return mapped;
	}

	return undefined;
}

export async function handleWorkflowRoutes(
	ctx: WorkflowRouteContext,
	req: Request,
	path: string,
	method: string,
): Promise<Response | null> {
	if (method === "GET" && path === "/api/metrics/cost") {
		const metrics = ctx.conductor.getCostMetrics();
		const allPearls = await ctx.pearls.getAll().catch(() => []);
		const byGoal: Record<string, { runs: number; inputTokens: number; outputTokens: number; usedTokens: number; costUsd: number; costEstimated: boolean }> = {};
		const goals = allPearls.filter((p) => p.type === "goal" || p.labels?.includes("goal"));
		for (const g of goals) {
			const children = allPearls.filter((p) => p.parent === g.id);
			let runs = 0;
			let inputTokens = 0;
			let outputTokens = 0;
			let usedTokens = 0;
			let costUsd = 0;
			let costEstimated = false;
			for (const child of children) {
				const mUsage = metrics.byMolecule[child.id] || metrics.byPearl[child.id];
				if (!mUsage) continue;
				runs += mUsage.runs;
				inputTokens += mUsage.inputTokens;
				outputTokens += mUsage.outputTokens;
				usedTokens += mUsage.usedTokens;
				costUsd += mUsage.costUsd;
				if (mUsage.costEstimated) costEstimated = true;
			}
			byGoal[g.id] = {
				runs,
				inputTokens,
				outputTokens,
				usedTokens,
				costUsd: Number(costUsd.toFixed(6)),
				costEstimated,
			};
		}
		return ctx.json({ ...metrics, byGoal });
	}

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

	if (method === "POST" && path === "/api/goals/from-plan") {
		const body = (await req.json()) as {
			pearlId?: string;
			plan?: Record<string, any>;
			selectedKeys?: string[];
			isolation?: "worktree" | "none";
			autonomyPreset?:
				| "strict-review"
				| "trusted-local"
				| "lights-out-safe"
				| "remote-worker-sandboxed";
			appendIntegrateStep?: boolean;
			seedBrain?: boolean;
			seedAgentsMd?: boolean;
		};

		let sourcePearl = null;
		let plan = body.plan;
		if (body.pearlId) {
			sourcePearl = await ctx.pearls.get(body.pearlId);
			if (sourcePearl.status !== "done") {
				return ctx.json(
					{
						error: `Plan pearl ${sourcePearl.id} is still in status '${sourcePearl.status}'. Wait for Gatekeeper verification to complete before launching.`,
					},
					409,
				);
			}
			if (!plan && sourcePearl.output && typeof sourcePearl.output === "object") {
				plan = sourcePearl.output as Record<string, any>;
			}
		}

		const isRoadmapPlan =
			plan && Array.isArray(plan.phases) && plan.phases.length > 0 && !Array.isArray(plan.tickets);

		if (!plan || (!isRoadmapPlan && (!Array.isArray(plan.tickets) || plan.tickets.length === 0))) {
			return ctx.json(
				{ error: "Plan must contain a non-empty tickets or phases array (from pearl output or request body)." },
				400,
			);
		}

		const selectedSet =
			Array.isArray(body.selectedKeys) && body.selectedKeys.length > 0
				? new Set(body.selectedKeys)
				: null;

		const resolveTicketKey = (t: Record<string, any>, idx: number) =>
			String(t.key || t.id || `t${idx + 1}`);

		const archMd =
			typeof plan.architecture_md === "string" && plan.architecture_md.trim()
				? plan.architecture_md.trim()
				: typeof plan.analysis?.architecture === "string" && plan.analysis.architecture.trim()
					? `# Architecture\n\n${plan.analysis.architecture.trim()}`
					: "";

		// Optionally seed .citadel/brain/concepts/architecture.md and invariants.md
		let seededBrainPath: string | undefined;
		let seededInvariantsPath: string | undefined;
		const invariantsMd =
			typeof plan.invariants_md === "string" && plan.invariants_md.trim()
				? plan.invariants_md.trim()
				: "";
		if (body.seedBrain !== false && (archMd || invariantsMd)) {
			const brain = new BrainIndex(ctx.brainRootDir);
			try {
				const title = String(plan.title || plan.goal || sourcePearl?.title || "Architecture");
				if (archMd) {
					const md = archMd.startsWith("---")
						? archMd
						: `---\ntitle: ${title} Architecture\ntags:\n  - architecture\n  - prd\n${sourcePearl ? `pearl_id: ${sourcePearl.id}\n` : ""}---\n\n${archMd}\n`;
					seededBrainPath = brain.writeEntry("concepts", "architecture", md);
				}
				if (invariantsMd) {
					const invMd = invariantsMd.startsWith("---")
						? invariantsMd
						: `---\ntitle: ${title} Project Invariants\ntags:\n  - invariants\n  - architecture\n  - prd\n${sourcePearl ? `pearl_id: ${sourcePearl.id}\n` : ""}---\n\n${invariantsMd}\n`;
					seededInvariantsPath = brain.writeEntry("concepts", "invariants", invMd);
				}
			} finally {
				brain.close();
			}
		}

		// Optionally append stack commands to AGENTS.md if commands are provided
		let seededAgentsMd = false;
		if (body.seedAgentsMd !== false && plan.commands && typeof plan.commands === "object") {
			const cmds = plan.commands as Record<string, string>;
			const cmdLines = Object.entries(cmds)
				.filter(([, v]) => typeof v === "string" && v.trim())
				.map(([k, v]) => `- **${k}**: \`${v.trim()}\``);
			if (cmdLines.length > 0) {
				const agentsPath = join(ctx.brainRootDir, "AGENTS.md");
				const existing = existsSync(agentsPath) ? await readFile(agentsPath, "utf-8") : "# Project Guidelines\n";
				if (!existing.includes("## Stack Commands")) {
					const block = `\n## Stack Commands\n${cmdLines.join("\n")}\n`;
					await writeFile(agentsPath, `${existing.trimEnd()}\n${block}`, "utf-8");
					seededAgentsMd = true;
				}
			}
		}

		if (isRoadmapPlan) {
			const rawPhases = (plan.phases as Array<Record<string, any>>).filter(
				(p, idx) => !selectedSet || selectedSet.has(resolveTicketKey(p, idx)),
			);
			if (rawPhases.length === 0) {
				return ctx.json({ error: "No phases selected to launch." }, 400);
			}
			const includedPhaseKeys = new Set(rawPhases.map((p, idx) => resolveTicketKey(p, idx)));
			const phases = rawPhases.map((p, idx) => {
				const key = resolveTicketKey(p, idx);
				const rawDeps = Array.isArray(p.dependsOn)
					? p.dependsOn
					: Array.isArray(p.depends_on)
						? p.depends_on
						: Array.isArray(p.needs)
							? p.needs
							: undefined;
				const rawSections = Array.isArray(p.spec_sections)
					? p.spec_sections
					: Array.isArray(p.specSections)
						? p.specSections
						: undefined;
				return {
					key,
					title: p.title ? String(p.title) : key,
					scope: String(p.scope || p.description || p.title || key),
					specSections: rawSections ? rawSections.map(String) : undefined,
					dependsOn: rawDeps ? rawDeps.map(String).filter((d) => includedPhaseKeys.has(d)) : undefined,
					exitCriteria:
						typeof p.exit_criteria === "string"
							? p.exit_criteria
							: typeof p.exitCriteria === "string"
								? p.exitCriteria
								: undefined,
				};
			});

			const created = await ctx.goalRunner.createStaggeredGoal({
				title: String(plan.title || sourcePearl?.title || "Generated Roadmap"),
				description: typeof plan.summary === "string" ? plan.summary : undefined,
				specPath:
					typeof sourcePearl?.context?.spec_path === "string" && sourcePearl.context.spec_path.trim()
						? sourcePearl.context.spec_path.trim()
						: "SPEC.md",
				stack: typeof plan.stack === "string" ? plan.stack : undefined,
				commands:
					plan.commands && typeof plan.commands === "object"
						? (plan.commands as Record<string, string>)
						: undefined,
				phases,
				isolation: body.isolation ?? "worktree",
				autonomyPreset: body.autonomyPreset,
				appendIntegrateStep: body.appendIntegrateStep ?? (body.isolation ?? "worktree") === "worktree",
			});

			if (sourcePearl) {
				const updated = await ctx.pearls.update(sourcePearl.id, {
					status: "done",
					context: {
						...(sourcePearl.context || {}),
						dispatched_goal_id: created.goalId,
					},
					acceptance_test: `Dispatched Staggered Goal ${created.goalId} (${phases.length} phases)`,
				});
				await ctx.pearls.addComment(
					sourcePearl.id,
					`Compiled roadmap into Staggered Goal \`${created.goalId}\` with ${phases.length} phases.`,
				);
				ctx.conductor.emitEvent("pearl:updated", { pearlId: sourcePearl.id, pearl: updated });
			}

			ctx.conductor.emitEvent("pearl:updated", { pearlId: created.goalId });
			return ctx.json(
				{ ...created, staggered: true, seededBrainPath, seededInvariantsPath, seededAgentsMd },
				201,
			);
		}

		const rawTickets = (plan.tickets as Array<Record<string, any>>).filter(
			(t, idx) => !selectedSet || selectedSet.has(resolveTicketKey(t, idx)),
		);
		if (rawTickets.length === 0) {
			return ctx.json({ error: "No tickets selected to launch." }, 400);
		}
		const includedKeys = new Set(rawTickets.map((t, idx) => resolveTicketKey(t, idx)));

		const planCommands =
			plan.commands && typeof plan.commands === "object"
				? (plan.commands as Record<string, unknown>)
				: undefined;
		const tickets = rawTickets.map((t, idx) => {
			const key = resolveTicketKey(t, idx);
			const descFromSteps = Array.isArray(t.steps)
				? t.steps.map((s: unknown) => `- ${String(s)}`).join("\n")
				: undefined;
			const rawProofs = t.proofs !== undefined ? t.proofs : t.acceptance;
			const rawFiles = Array.isArray(t.affected_files)
				? t.affected_files
				: Array.isArray(t.affectedFiles)
					? t.affectedFiles
					: Array.isArray(t.files)
						? t.files
						: undefined;
			const rawDeps = Array.isArray(t.dependsOn)
				? t.dependsOn
				: Array.isArray(t.depends_on)
					? t.depends_on
					: Array.isArray(t.needs)
						? t.needs
						: undefined;

			return {
				key,
				title: t.title ? String(t.title) : key,
				description: t.description ? String(t.description) : descFromSteps,
				assignee: t.assignee ? String(t.assignee) : undefined,
				labels: Array.isArray(t.labels) ? t.labels.map(String) : undefined,
				dependsOn: rawDeps ? rawDeps.map(String).filter((d) => includedKeys.has(d)) : undefined,
				affectedFiles: rawFiles ? rawFiles.map(String) : undefined,
				proofs: normalizeTicketProofs(rawProofs, planCommands),
			};
		});

		const created = await ctx.goalRunner.createGoal({
			title: String(plan.title || sourcePearl?.title || "Generated Goal"),
			description: typeof plan.summary === "string" ? plan.summary : undefined,
			tickets,
			isolation: body.isolation ?? "worktree",
			autonomyPreset: body.autonomyPreset,
			appendIntegrateStep: body.appendIntegrateStep ?? (body.isolation ?? "worktree") === "worktree",
		});

		if (sourcePearl) {
			const updated = await ctx.pearls.update(sourcePearl.id, {
				status: "done",
				context: {
					...(sourcePearl.context || {}),
					dispatched_goal_id: created.goalId,
				},
				acceptance_test: `Dispatched Goal ${created.goalId} (${Object.keys(created.ticketIds).length} tickets)`,
			});
			await ctx.pearls.addComment(
				sourcePearl.id,
				`Compiled plan into Goal \`${created.goalId}\` with ${Object.keys(created.ticketIds).length} tickets.`,
			);
			ctx.conductor.emitEvent("pearl:updated", { pearlId: sourcePearl.id, pearl: updated });
		}

		ctx.conductor.emitEvent("pearl:updated", { pearlId: created.goalId });
		return ctx.json({ ...created, seededBrainPath, seededAgentsMd }, 201);
	}

	if (method === "POST" && path === "/api/goals/expand-phase") {
		const body = (await req.json()) as {
			pearlId?: string;
			selectedKeys?: string[];
		};
		if (!body.pearlId) {
			return ctx.json({ error: "Missing required field: pearlId" }, 400);
		}
		const sourcePearl = await ctx.pearls.get(body.pearlId);
		if (sourcePearl.status !== "done") {
			return ctx.json(
				{
					error: `Phase plan pearl ${sourcePearl.id} is still in status '${sourcePearl.status}'. Wait for Gatekeeper verification to complete before launching.`,
				},
				409,
			);
		}
		const plan =
			sourcePearl.output && typeof sourcePearl.output === "object"
				? (sourcePearl.output as Record<string, any>)
				: null;
		if (!plan || !Array.isArray(plan.tickets) || plan.tickets.length === 0) {
			return ctx.json({ error: "Phase plan pearl output must contain a non-empty tickets array." }, 400);
		}

		const selectedSet =
			Array.isArray(body.selectedKeys) && body.selectedKeys.length > 0
				? new Set(body.selectedKeys)
				: null;
		const resolveKey = (t: Record<string, any>, idx: number) => String(t.key || t.id || `t${idx + 1}`);
		const rawTickets = (plan.tickets as Array<Record<string, any>>).filter(
			(t, idx) => !selectedSet || selectedSet.has(resolveKey(t, idx)),
		);
		if (rawTickets.length === 0) {
			return ctx.json({ error: "No tickets selected to launch." }, 400);
		}
		const includedKeys = new Set(rawTickets.map((t, idx) => resolveKey(t, idx)));
		const phaseCommands =
			sourcePearl.context?.commands && typeof sourcePearl.context.commands === "object"
				? (sourcePearl.context.commands as Record<string, unknown>)
				: undefined;
		const tickets = rawTickets.map((t, idx) => {
			const key = resolveKey(t, idx);
			const descFromSteps = Array.isArray(t.steps)
				? t.steps.map((s: unknown) => `- ${String(s)}`).join("\n")
				: undefined;
			const rawProofs = t.proofs !== undefined ? t.proofs : t.acceptance;
			const rawFiles = Array.isArray(t.affected_files)
				? t.affected_files
				: Array.isArray(t.affectedFiles)
					? t.affectedFiles
					: Array.isArray(t.files)
						? t.files
						: undefined;
			const rawDeps = Array.isArray(t.dependsOn)
				? t.dependsOn
				: Array.isArray(t.depends_on)
					? t.depends_on
					: Array.isArray(t.needs)
						? t.needs
						: undefined;
			return {
				key,
				title: t.title ? String(t.title) : key,
				description: t.description ? String(t.description) : descFromSteps,
				assignee: t.assignee ? String(t.assignee) : undefined,
				labels: Array.isArray(t.labels) ? t.labels.map(String) : undefined,
				dependsOn: rawDeps ? rawDeps.map(String).filter((d) => includedKeys.has(d)) : undefined,
				affectedFiles: rawFiles ? rawFiles.map(String) : undefined,
				proofs: normalizeTicketProofs(rawProofs, phaseCommands),
			};
		});

		const expanded = await ctx.goalRunner.expandPhase({
			planPearlId: sourcePearl.id,
			tickets,
		});

		const updated = await ctx.pearls.update(sourcePearl.id, {
			status: "done",
			context: {
				...(sourcePearl.context || {}),
				dispatched_goal_id: expanded.gateId,
			},
			acceptance_test: `Expanded Phase ${expanded.phaseKey} (${Object.keys(expanded.ticketIds).length} tickets under ${expanded.gateId})`,
		});
		await ctx.pearls.addComment(
			sourcePearl.id,
			`Expanded Phase \`${expanded.phaseKey}\` into ${Object.keys(expanded.ticketIds).length} tickets under gate \`${expanded.gateId}\`.`,
		);
		ctx.conductor.emitEvent("pearl:updated", { pearlId: sourcePearl.id, pearl: updated });
		ctx.conductor.emitEvent("pearl:updated", { pearlId: expanded.gateId });
		return ctx.json(expanded, 201);
	}

	if (method === "POST" && path === "/api/goals/dismiss-remediation") {
		const body = (await req.json()) as { pearlId?: string };
		if (!body.pearlId) {
			return ctx.json({ error: "Missing required field: pearlId" }, 400);
		}
		const sourcePearl = await ctx.pearls.get(body.pearlId);
		if (sourcePearl.status !== "done") {
			return ctx.json(
				{
					error: `Audit pearl ${sourcePearl.id} is still in status '${sourcePearl.status}'. Wait for Gatekeeper verification to complete before dismissing.`,
				},
				409,
			);
		}
		const gateId =
			typeof sourcePearl.context?.phase_gate_id === "string"
				? sourcePearl.context.phase_gate_id
				: sourcePearl.parent;
		if (!gateId) {
			return ctx.json({ error: `Pearl ${body.pearlId} has no associated Phase Gate.` }, 400);
		}
		const updatedSource = await ctx.pearls.update(sourcePearl.id, {
			context: {
				...(sourcePearl.context || {}),
				dispatched_goal_id: "dismissed",
			},
		});
		await ctx.pearls.addComment(
			sourcePearl.id,
			`Remediation findings dismissed by human — passing Phase Gate \`${gateId}\`.`,
		);
		const updatedGate = await ctx.pearls.update(gateId, {
			// @ts-expect-error remove_labels is supported by PearlsClient.update
			remove_labels: ["phase:awaiting-remediation"],
		});
		await ctx.pearls.addComment(
			gateId,
			`Phase remediation dismissed by human on \`${sourcePearl.id}\` — closing gate.`,
		);
		ctx.conductor.emitEvent("pearl:updated", { pearlId: sourcePearl.id, pearl: updatedSource });
		ctx.conductor.emitEvent("pearl:updated", { pearlId: gateId, pearl: updatedGate });
		await ctx.conductor.tryAutoCloseContainer(updatedGate).catch(() => {});
		return ctx.json({ dismissed: true, pearlId: sourcePearl.id, gateId });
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
			return ctx.json({
				entries: brain.listEntries(),
				lessons: brain.listLessons(),
			});
		} finally {
			brain.close();
		}
	}

	if (method === "POST" && path === "/api/brain/lessons") {
		const body = (await req.json()) as {
			title?: string;
			slug?: string;
			pearlId?: string;
			rejectionFeedback?: string;
			resolutionNote?: string;
			paths?: string[];
			tags?: string[];
		};
		if (!body.title?.trim() || !body.rejectionFeedback?.trim()) {
			return ctx.json({ error: "Missing required fields: title, rejectionFeedback" }, 400);
		}
		const brain = new BrainIndex(ctx.brainRootDir);
		try {
			const lesson = brain.recordLessonCandidate({
				title: body.title.trim(),
				slug: body.slug?.trim(),
				pearlId: body.pearlId,
				rejectionFeedback: body.rejectionFeedback.trim(),
				resolutionNote: body.resolutionNote?.trim(),
				paths: body.paths,
				tags: body.tags,
			});
			return ctx.json({ lesson }, 201);
		} finally {
			brain.close();
		}
	}

	const promoteLessonMatch = path.match(/^\/api\/brain\/lessons\/([^/]+)\/promote$/);
	if (method === "POST" && promoteLessonMatch?.[1]) {
		const slug = decodeURIComponent(promoteLessonMatch[1]);
		if (!FORMULA_NAME_REGEX.test(slug)) {
			return ctx.json({ error: "Invalid lesson slug" }, 400);
		}
		const body = (await req.json().catch(() => ({}))) as {
			targetKind?: "concepts" | "decisions";
			targetSlug?: string;
		};
		const targetKind = body.targetKind === "decisions" ? "decisions" : "concepts";
		const brain = new BrainIndex(ctx.brainRootDir);
		try {
			const entry = brain.promoteLesson(slug, targetKind, body.targetSlug);
			if (!entry) {
				return ctx.json({ error: `Lesson candidate not found: ${slug}` }, 404);
			}
			return ctx.json({ promoted: true, entry });
		} finally {
			brain.close();
		}
	}

	const deleteLessonMatch = path.match(/^\/api\/brain\/lessons\/([^/]+)$/);
	if (method === "DELETE" && deleteLessonMatch?.[1]) {
		const slug = decodeURIComponent(deleteLessonMatch[1]);
		if (!FORMULA_NAME_REGEX.test(slug)) {
			return ctx.json({ error: "Invalid lesson slug" }, 400);
		}
		const brain = new BrainIndex(ctx.brainRootDir);
		try {
			const dismissed = brain.dismissLesson(slug);
			return ctx.json({ dismissed, slug }, dismissed ? 200 : 404);
		} finally {
			brain.close();
		}
	}

	const brainMatch = path.match(/^\/api\/brain\/(concepts|decisions|lessons)\/([^/]+)$/);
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
		let worktrees: unknown[] = [];
		if (ctx.worktrees) {
			try {
				worktrees = ctx.worktrees.list();
			} catch {
				worktrees = [];
			}
		}
		return ctx.json({ worktrees });
	}

	const worktreeStatusMatch = path.match(/^\/api\/worktrees\/([^/]+)\/status$/);
	if (method === "GET" && worktreeStatusMatch?.[1]) {
		const moleculeId = decodeURIComponent(worktreeStatusMatch[1]);
		if (!ctx.worktrees) {
			return ctx.json({ error: "Worktree manager not enabled" }, 404);
		}
		const status = ctx.worktrees.getIntegrationStatus(moleculeId);
		if (!status) {
			return ctx.json({ error: `No active worktree for molecule ${moleculeId}` }, 404);
		}
		return ctx.json({ status });
	}

	const integrateWorktreeMatch = path.match(/^\/api\/worktrees\/([^/]+)\/integrate$/);
	if (method === "POST" && integrateWorktreeMatch?.[1]) {
		const moleculeId = decodeURIComponent(integrateWorktreeMatch[1]);
		if (!ctx.worktrees) {
			return ctx.json({ error: "Worktree manager not enabled" }, 404);
		}
		const wt = ctx.worktrees.get(moleculeId);
		if (!wt || wt.status !== "active") {
			return ctx.json({ error: `No active worktree for molecule ${moleculeId}` }, 404);
		}
		const status = ctx.worktrees.getIntegrationStatus(moleculeId);
		if (!status) {
			return ctx.json({ error: `Unable to inspect worktree for molecule ${moleculeId}` }, 404);
		}

		const body = (await req.json().catch(() => ({}))) as {
			mode?: "auto" | "local" | "pr";
			strategy?: "ff-only" | "squash";
			baseBranch?: string;
			title?: string;
			body?: string;
			draft?: boolean;
			cleanup?: boolean;
			runProofs?: boolean;
			pearlId?: string;
			commitMessage?: string;
		};

		const mode =
			body.mode === "local" || body.mode === "pr"
				? body.mode
				: status.hasRemote
					? "pr"
					: "local";
		const targetPearlId = body.pearlId || moleculeId;
		const pearl = await ctx.pearls.get(targetPearlId).catch(() => null);

		// Optional post-rebase command proof verification before landing/pushing
		if (body.runProofs !== false && pearl) {
			const reqProofs = Array.isArray(pearl.context?.required_proofs)
				? (pearl.context.required_proofs as Array<{ kind: string; label: string; command?: string; required?: boolean }>)
				: [];
			const cmdProofs = reqProofs.filter((p) => p.kind === "command" && p.command?.trim() && p.required !== false);
			if (cmdProofs.length > 0 && existsSync(wt.path)) {
				const rebase = ctx.worktrees.rebaseOntoBase(moleculeId, {
					baseBranch: body.baseBranch || status.baseBranch,
					fetch: mode === "pr",
					abortOnConflict: true,
				});
				if (!rebase.ok) {
					return ctx.json(
						{
							ok: false,
							mode,
							conflicted: rebase.conflicted,
							conflictedFiles: rebase.conflictedFiles,
							error: rebase.message || "Rebase conflict before proof verification",
						},
						409,
					);
				}

				const existingProofs = Array.isArray(pearl.context?.proofs)
					? [...(pearl.context.proofs as Array<Record<string, unknown>>)]
					: [];
				const failedProofs: Array<{ label: string; command: string; output: string }> = [];
				for (const cp of cmdProofs) {
					const res = spawnSync(cp.command!, {
						cwd: wt.path,
						shell: true,
						encoding: "utf-8",
						timeout: 60_000,
					});
					const combined = `${res.stdout || ""}${res.stderr ? `\n${res.stderr}` : ""}`.trim();
					existingProofs.push({
						kind: "command",
						label: cp.label,
						status: res.status === 0 ? "pass" : "fail",
						command: cp.command,
						output: combined.slice(0, 4000),
						recorded_by: "integrator",
						recorded_at: new Date().toISOString(),
					});
					if (res.status !== 0) {
						failedProofs.push({
							label: cp.label,
							command: cp.command!,
							output: combined.slice(0, 1000),
						});
					}
				}
				const updatedProofPearl = await ctx.pearls.update(pearl.id, {
					context: { ...(pearl.context || {}), proofs: existingProofs },
				});
				ctx.conductor.emitEvent("pearl:updated", { pearlId: pearl.id, pearl: updatedProofPearl });
				if (failedProofs.length > 0) {
					await ctx.pearls.addComment(
						pearl.id,
						`Integration blocked: post-rebase proofs failed (${failedProofs.map((f) => f.label).join(", ")}).`,
					);
					return ctx.json(
						{
							ok: false,
							mode,
							error: `Post-rebase proofs failed: ${failedProofs.map((f) => f.label).join(", ")}`,
							failedProofs,
						},
						422,
					);
				}
			}
		}

		if (mode === "local") {
			const result = ctx.worktrees.landLocal(moleculeId, {
				baseBranch: body.baseBranch || status.baseBranch,
				strategy: body.strategy || "ff-only",
				commitMessage: body.commitMessage || (pearl ? `feat: ${pearl.title} [${pearl.id}]` : undefined),
				cleanup: body.cleanup !== false,
				fetch: false,
			});
			if (!result.ok) {
				return ctx.json({ ...result, mode }, result.conflicted ? 409 : 400);
			}
			if (result.cleaned) {
				ctx.conductor.emitEvent("worktree:cleaned", { moleculeId });
			}
			if (pearl) {
				const updated = await ctx.pearls.update(pearl.id, {
					status: "done",
					acceptance_test: `Landed locally onto ${result.baseBranch} (${result.strategy}) at ${result.headSha?.slice(0, 8) || "HEAD"}`,
				});
				await ctx.pearls.addComment(
					pearl.id,
					`Worktree branch \`${result.mergedBranch}\` landed onto \`${result.baseBranch}\` (${result.strategy}, commit \`${result.headSha?.slice(0, 8) || "HEAD"}\`).`,
				);
				ctx.conductor.emitEvent("pearl:updated", { pearlId: pearl.id, pearl: updated });
				if (pearl.parent) {
					const parent = await ctx.pearls.get(pearl.parent).catch(() => null);
					if (parent && parent.status !== "done") {
						await ctx.conductor.tryAutoCloseContainer(parent).catch(() => {});
					}
				}
			}
			return ctx.json({ ...result, mode });
		}

		const prResult = ctx.worktrees.openPullRequest(moleculeId, {
			title: body.title || pearl?.title || `Integrate ${wt.branch}`,
			body: body.body || pearl?.description || undefined,
			baseBranch: body.baseBranch || status.baseBranch,
			draft: body.draft,
			rebaseFirst: true,
		});
		if (!prResult.ok) {
			return ctx.json({ ...prResult, mode }, prResult.conflicted ? 409 : 400);
		}
		if (pearl && prResult.prUrl) {
			const updated = await ctx.pearls.update(pearl.id, {
				status: pearl.status === "done" ? "done" : "review",
				context: {
					...(pearl.context || {}),
					pr_url: prResult.prUrl,
				},
			});
			await ctx.pearls.addComment(
				pearl.id,
				`${prResult.alreadyExisted ? "Linked existing" : "Opened"} Pull Request: ${prResult.prUrl}`,
			);
			ctx.conductor.emitEvent("pearl:updated", { pearlId: pearl.id, pearl: updated });
		}
		return ctx.json({ ...prResult, mode });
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
