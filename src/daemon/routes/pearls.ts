import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { BrainIndex } from "../../core/brain";
import { type PearlStatus, PearlStatusSchema, type PearlsClient } from "../../core/pearls";
import type { WorkQueue } from "../../core/queue";
import type { Conductor } from "../../services/conductor";
import type { WorktreeManager } from "../../services/worktree-manager";

export interface PearlRouteContext {
	pearls: PearlsClient;
	queue: WorkQueue;
	conductor: Conductor;
	worktrees?: WorktreeManager;
	brainRootDir: string;
	hasCustomPearls: boolean;
	json: (data: unknown, status?: number) => Response;
}

async function handlePearlReadWriteRoutes(
	ctx: PearlRouteContext,
	req: Request,
	url: URL,
	path: string,
	method: string,
): Promise<Response | null> {
	if (method === "POST" && path === "/api/pearls") {
		const body = (await req.json()) as {
			title?: string;
			description?: string;
			priority?: 0 | 1 | 2 | 3 | 4;
			labels?: string[];
			runtime?: "ai-sdk" | "acp" | "docker-sandbox" | "remote";
			acpPreset?: "claude-code" | "codex" | "gemini" | "opencode" | "ollama-opencode";
			model?: string;
			autoLand?: boolean;
			proofs?: Array<{
				kind: "command" | "file" | "pr" | "manual";
				label: string;
				command?: string;
				path?: string;
				required?: boolean;
			}>;
		};
		if (!body.title?.trim()) {
			return ctx.json({ error: "Missing required field: title" }, 400);
		}
		const context: Record<string, unknown> = {};
		if (body.runtime || body.acpPreset || body.model) {
			context.runtime_override = {
				runtime: body.runtime,
				acpPreset: body.acpPreset,
				model: body.model,
			};
		}
		if (body.autoLand === true) {
			context.auto_land = true;
		}
		if (Array.isArray(body.proofs) && body.proofs.length > 0) {
			context.required_proofs = body.proofs.map((p) => ({
				kind: p.kind,
				label: p.label,
				command: p.command,
				path: p.path,
				required: p.required ?? true,
			}));
		}
		const pearl = await ctx.pearls.create(body.title.trim(), {
			description: body.description?.trim() || undefined,
			priority: body.priority ?? 2,
			labels: body.labels,
			context: Object.keys(context).length > 0 ? context : undefined,
		});
		ctx.conductor.emitEvent("pearl:updated", { pearlId: pearl.id, pearl });
		return ctx.json({ pearl }, 201);
	}

	if (method === "GET" && path === "/api/pearls") {
		if (!ctx.hasCustomPearls && !existsSync(join(ctx.brainRootDir, ".pearls"))) {
			return ctx.json({ pearls: [], tickets: [] });
		}
		const statusParam = url.searchParams.get("status");
		let pearls: Awaited<ReturnType<PearlsClient["getAll"]>>;
		if (statusParam) {
			const parsedStatus = PearlStatusSchema.safeParse(statusParam);
			if (!parsedStatus.success) {
				return ctx.json({ error: `Invalid status filter: ${statusParam}` }, 400);
			}
			pearls = await ctx.pearls.list(parsedStatus.data);
		} else {
			pearls = await ctx.pearls.getAll();
		}
		const tickets = ctx.queue.getAllTickets();
		const telemetry = ctx.conductor.getAllTelemetry();
		return ctx.json({ pearls, tickets, telemetry });
	}

	const diffMatch = path.match(/^\/api\/pearls\/([^/]+)\/diff$/);
	if (method === "GET" && diffMatch?.[1]) {
		const id = decodeURIComponent(diffMatch[1]);
		const pearl = await ctx.pearls.get(id);
		const slot = ctx.worktrees?.getTaskSlot(id);
		const moleculeId =
			(typeof pearl.context?.worktree_molecule_id === "string" &&
				pearl.context.worktree_molecule_id) ||
			pearl.parent ||
			pearl.id;
		const wt = ctx.worktrees?.get(moleculeId);
		const cwd =
			slot && existsSync(slot.path)
				? slot.path
				: wt && wt.status === "active" && existsSync(wt.path)
					? wt.path
					: ctx.brainRootDir;
		const branch = slot?.taskBranch || wt?.branch || null;

		let baseRef = "HEAD";
		for (const candidate of ["origin/main", "main", "master"]) {
			const check = spawnSync("git", ["rev-parse", "--verify", "--quiet", candidate], { cwd });
			if (check.status === 0) {
				baseRef = candidate;
				break;
			}
		}

		const pathExcludes = ["--", ".", ":!.pearls"];
		const rangeArgs =
			baseRef === "HEAD"
				? ["diff", "HEAD", ...pathExcludes]
				: ["diff", `${baseRef}...HEAD`, ...pathExcludes];
		let diffRes = spawnSync("git", rangeArgs, {
			cwd,
			encoding: "utf-8",
			maxBuffer: 5 * 1024 * 1024,
		});
		let filesRes = spawnSync(
			"git",
			baseRef === "HEAD"
				? ["diff", "HEAD", "--name-only", ...pathExcludes]
				: ["diff", `${baseRef}...HEAD`, "--name-only", ...pathExcludes],
			{ cwd, encoding: "utf-8" },
		);

		if (!diffRes.stdout?.trim()) {
			diffRes = spawnSync("git", ["diff", "HEAD", ...pathExcludes], {
				cwd,
				encoding: "utf-8",
				maxBuffer: 5 * 1024 * 1024,
			});
			filesRes = spawnSync("git", ["diff", "HEAD", "--name-only", ...pathExcludes], {
				cwd,
				encoding: "utf-8",
			});
		}

		const files = (filesRes.stdout || "")
			.split("\n")
			.map((f) => f.trim())
			.filter(Boolean);

		return ctx.json({
			pearlId: id,
			cwd,
			branch,
			baseRef,
			files,
			diff: diffRes.stdout || "",
		});
	}

	const activityMatch = path.match(/^\/api\/pearls\/([^/]+)\/activity$/);
	if (method === "GET" && activityMatch?.[1]) {
		const id = decodeURIComponent(activityMatch[1]);
		const q = url.searchParams.get("q") || undefined;
		const kind = url.searchParams.get("kind") || undefined;
		const limitParam = url.searchParams.get("limit");
		const limit = limitParam ? Number.parseInt(limitParam, 10) : 200;
		const store = ctx.conductor.getActivityStore();
		const events = store ? store.list(id, { q, kind, limit: Number.isFinite(limit) ? limit : 200 }) : [];
		const telemetry = ctx.conductor.getTelemetry(id) || null;
		return ctx.json({ pearlId: id, events, telemetry });
	}

	const pearlDetailMatch = path.match(/^\/api\/pearls\/([^/]+)$/);
	if (method === "GET" && pearlDetailMatch?.[1]) {
		const id = decodeURIComponent(pearlDetailMatch[1]);
		const pearl = await ctx.pearls.get(id);
		const comments = await ctx.pearls.listComments(id).catch(() => []);
		const latestTicket = ctx.queue.getLatestTicket(id);
		const activeTicket = ctx.queue.getActiveTicket(id);
		const session = ctx.queue.getSession(id);
		const telemetry = ctx.conductor.getTelemetry(id) || null;
		const overridePreset =
			typeof pearl.context?.autonomy_preset === "string"
				? pearl.context.autonomy_preset
				: undefined;
		const effectivePolicy = ctx.conductor.getEffectivePolicy(overridePreset);
		const store = ctx.conductor.getActivityStore();
		const moleculeId = pearl.parent || pearl.id;
		const cost = store
			? {
					pearl: store.getUsageRollup({ pearlId: id }),
					molecule: store.getUsageRollup({ moleculeId }),
					budget: {
						maxCostUsdPerTicket: effectivePolicy.policy.maxCostUsdPerTicket,
						maxCostUsdPerMolecule: effectivePolicy.policy.maxCostUsdPerMolecule,
						maxTokensPerMolecule: effectivePolicy.policy.maxTokensPerMolecule,
					},
				}
			: undefined;
		const runs = store ? store.getRunUsageForPearl(id) : [];
		const ticketHistory = ctx.conductor
			.getQueueInstance()
			.getAllTickets()
			.filter((t) => t.pearl_id === id)
			.sort((a, b) => a.created_at - b.created_at);
		return ctx.json({
			pearl,
			comments,
			latestTicket,
			activeTicket,
			session,
			telemetry,
			effectivePolicy,
			cost,
			runs,
			ticketHistory,
		});
	}

	return null;
}

async function handlePearlActionRoutes(
	ctx: PearlRouteContext,
	req: Request,
	path: string,
	method: string,
): Promise<Response | null> {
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
			return ctx.json({ error: `Invalid target status: ${body.status}` }, 400);
		}
		const updated = await ctx.pearls.update(id, {
			status: parsedStatus.data,
			acceptance_test: body.acceptance_test,
			labels: body.labels,
		});
		ctx.conductor.emitEvent("pearl:updated", { pearlId: id, pearl: updated });
		return ctx.json({ pearl: updated });
	}

	const decisionMatch = path.match(/^\/api\/pearls\/([^/]+)\/decision$/);
	if (method === "POST" && decisionMatch?.[1]) {
		const id = decodeURIComponent(decisionMatch[1]);
		const body = (await req.json()) as {
			optionId?: string;
			freeText?: string;
			resolvedBy?: string;
			recordAdr?: boolean;
		};
		const current = await ctx.pearls.get(id);
		const existingContext = current.context || {};
		const pendingMeta = existingContext.pending_decision as
			| {
					source?: string;
					question?: string;
					context_refs?: string[];
					options?: Array<{ id?: string; label?: string }>;
			  }
			| undefined;
		const matchedOption = body.optionId
			? pendingMeta?.options?.find((o) => o.id === body.optionId)
			: undefined;
		const resolution = {
			option_id: body.optionId,
			option_label: matchedOption?.label,
			free_text: body.freeText,
			question: pendingMeta?.question,
			resolved_by: body.resolvedBy || "human",
			resolved_at: new Date().toISOString(),
			record_adr: body.recordAdr === true,
		};
		const history = Array.isArray(existingContext.decisions)
			? [...(existingContext.decisions as unknown[]), resolution]
			: [resolution];

		const isStuckDecision = pendingMeta?.source === "stuck_sweeper";

		if (isStuckDecision && body.optionId === "reset") {
			ctx.queue.clearSession(id);
		ctx.queue.resetPearl(id);
		} else if (isStuckDecision && body.optionId === "requeue") {
			ctx.queue.requeue(id, "human_requeue");
		}

		const isRejectionEscalation = Number(existingContext.rejection_count || 0) > 0;
		const isWorkerFailed = pendingMeta?.source === "worker_failed";
		const isCloseFailed = isWorkerFailed && body.optionId === "close_failed";
		const nextStatus =
			isStuckDecision && body.optionId === "abort"
				? "needs_human"
				: (isRejectionEscalation || isWorkerFailed) && body.optionId === "approve"
					? "done"
					: isCloseFailed
						? "done"
						: "open";
		const removeLabels =
			nextStatus === "needs_human"
				? ["hitl", "hitl:decision", "escalation"]
				: ["hitl", "hitl:decision", "escalation", "needs_human", "verify", "evaluator-incomplete"];
		const addLabels = isCloseFailed
			? Array.from(new Set([...(current.labels || []), "failed"]))
			: undefined;

		const updated = await ctx.pearls.update(id, {
			status: nextStatus,
			...(addLabels ? { labels: addLabels } : {}),
			...(nextStatus === "done"
				? {
						acceptance_test: isCloseFailed
							? `Closed as failed by ${resolution.resolved_by} via Decision Card`
							: `Approved by ${resolution.resolved_by} via Decision Card`,
					}
				: {}),
			context: {
				...existingContext,
				pending_decision: null,
				last_decision: resolution,
				decisions: history,
				...(body.optionId === "retry" ? { rejection_count: 0 } : {}),
				...(isStuckDecision
					? {
							stale_recoveries: 0,
							stuck_reason: body.optionId === "abort" ? "aborted_by_human" : null,
						}
					: {}),
			},
			// @ts-expect-error remove_labels is supported by PearlsClient.update
			remove_labels: removeLabels,
		});
		await ctx.pearls.addComment(
			id,
			`Decision resolved by ${resolution.resolved_by}: ${body.optionId || body.freeText || "(empty)"}`,
		);

		const isOperationalEscalation =
			isStuckDecision ||
			isWorkerFailed ||
			pendingMeta?.source === "gatekeeper_rejection" ||
			Boolean(pendingMeta?.question?.startsWith("Gatekeeper rejected this")) ||
			Boolean(pendingMeta?.question?.startsWith("Integration of branch "));
		const shouldRecordAdr =
			body.recordAdr === true && (!isOperationalEscalation || Boolean(body.freeText?.trim()));

		if (shouldRecordAdr) {
			const pending = existingContext.pending_decision as
				| { question?: string; context_refs?: string[] }
				| undefined;
			const brain = new BrainIndex(ctx.brainRootDir);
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

		if (nextStatus === "open") {
			ctx.queue.clearSession(id);
		}
		ctx.conductor.emitEvent("decision:resolved", { pearlId: id, resolution });
		ctx.conductor.emitEvent("pearl:updated", { pearlId: id, pearl: updated });
		return ctx.json({ pearl: updated, resolution });
	}

	const followupMatch = path.match(/^\/api\/pearls\/([^/]+)\/followup$/);
	if (method === "POST" && followupMatch?.[1]) {
		const id = decodeURIComponent(followupMatch[1]);
		const body = (await req.json()) as { message?: string; author?: string };
		const message = body.message?.trim();
		if (!message) {
			return ctx.json({ error: "Missing required field: message" }, 400);
		}
		const current = await ctx.pearls.get(id);
		const author = body.author || "human";
		const existingContext = current.context || {};
		const followUps = Array.isArray(existingContext.follow_ups)
			? [...(existingContext.follow_ups as unknown[])]
			: [];
		followUps.push({ author, message, created_at: new Date().toISOString() });

		const updated = await ctx.pearls.update(id, {
			status: "open",
			context: {
				...existingContext,
				follow_up_message: message,
				follow_ups: followUps,
			},
		});
		await ctx.pearls.addComment(id, `[Follow-up from ${author}] ${message}`);
		ctx.conductor.emitEvent("pearl:updated", { pearlId: id, pearl: updated });
		return ctx.json({ pearl: updated });
	}

	const resetMatch = path.match(/^\/api\/pearls\/([^/]+)\/reset$/);
	if (method === "POST" && resetMatch?.[1]) {
		const id = decodeURIComponent(resetMatch[1]);
		const current = await ctx.pearls.get(id);
		const cleanedLabels = (current.labels || []).filter(
			(l) => l !== "escalation" && l !== "evaluator-incomplete",
		);
		const ctxObj = { ...(current.context || {}) } as Record<string, unknown>;
		delete ctxObj.pending_decision;
		delete ctxObj.rejection_count;
		delete ctxObj.stale_recoveries;
		ctx.queue.clearSession(id);
		ctx.queue.resetPearl(id);
		const updated = await ctx.pearls.update(id, {
			status: "open",
			labels: cleanedLabels,
			context: ctxObj,
		});
		ctx.conductor.emitEvent("pearl:updated", { pearlId: id, pearl: updated });
		return ctx.json({ pearl: updated, reset: true });
	}

	const reassignMatch = path.match(/^\/api\/pearls\/([^/]+)\/reassign$/);
	if (method === "POST" && reassignMatch?.[1]) {
		const id = decodeURIComponent(reassignMatch[1]);
		const body = (await req.json()) as { role?: string; reason?: string };
		const role = body.role?.trim();
		if (!role) {
			return ctx.json({ error: "Missing required field: role" }, 400);
		}
		const current = await ctx.pearls.get(id);
		const ticket = ctx.queue.reassign(id, role, body.reason);
		if (!ticket) {
			ctx.queue.enqueue(id, current.priority, role);
		}
		const updated = await ctx.pearls.update(id, {
			status: current.status === "in_progress" ? "open" : current.status,
			assignee: role,
		});
		await ctx.pearls.addComment(
			id,
			`Reassigned queue ownership to role "${role}"${body.reason ? `: ${body.reason}` : ""}`,
		);
		ctx.conductor.emitEvent("ticket:queued", { pearlId: id, role });
		ctx.conductor.emitEvent("pearl:updated", { pearlId: id, pearl: updated });
		return ctx.json({ pearl: updated, ticket, role });
	}

	const wakeMatch = path.match(/^\/api\/pearls\/([^/]+)\/wake$/);
	if (method === "POST" && wakeMatch?.[1]) {
		const id = decodeURIComponent(wakeMatch[1]);
		const current = await ctx.pearls.get(id);
		const ticket = ctx.queue.wakeNow(id);
		if (!ticket && current.status === "open") {
			ctx.queue.enqueue(id, current.priority, current.assignee || "worker");
		}
		await ctx.pearls.addComment(id, "Woken manually for immediate queue pickup.");
		ctx.conductor.emitEvent("ticket:queued", { pearlId: id, role: ticket?.target_role || current.assignee || "worker" });
		return ctx.json({ pearlId: id, woken: true, ticket });
	}

	const requeueMatch = path.match(/^\/api\/pearls\/([^/]+)\/requeue$/);
	if (method === "POST" && requeueMatch?.[1]) {
		const id = decodeURIComponent(requeueMatch[1]);
		let body: { reason?: string } = {};
		try {
			body = (await req.json()) as { reason?: string };
		} catch {
			// optional body
		}
		const current = await ctx.pearls.get(id);
		ctx.queue.clearSession(id);
		const ticket = ctx.queue.requeue(id, body.reason);
		if (!ticket) {
			ctx.queue.enqueue(id, current.priority, current.assignee || "worker");
		}
		const updated =
			current.status === "in_progress"
				? await ctx.pearls.update(id, { status: "open" })
				: current;
		await ctx.pearls.addComment(
			id,
			`Requeued manually${body.reason ? `: ${body.reason}` : ""}`,
		);
		ctx.conductor.emitEvent("ticket:queued", { pearlId: id, role: ticket?.target_role || current.assignee || "worker" });
		ctx.conductor.emitEvent("pearl:updated", { pearlId: id, pearl: updated });
		return ctx.json({ pearl: updated, ticket, requeued: true });
	}

	const resumeMatch = path.match(/^\/api\/pearls\/([^/]+)\/resume$/);
	if (method === "POST" && resumeMatch?.[1]) {
		const id = decodeURIComponent(resumeMatch[1]);
		const current = await ctx.pearls.get(id);
		const session = ctx.queue.getSession(id);
		const ticket = ctx.queue.requeue(id, "manual_resume");
		if (!ticket) {
			ctx.queue.enqueue(id, current.priority, current.assignee || "worker");
		}
		const updated = await ctx.pearls.update(id, { status: "open" });
		await ctx.pearls.addComment(
			id,
			session
				? `Resuming saved ${session.runtime} session (${session.session_id}).`
				: "Resuming task (no saved session; will start new session).",
		);
		ctx.conductor.emitEvent("ticket:queued", {
			pearlId: id,
			role: ticket?.target_role || current.assignee || "worker",
		});
		ctx.conductor.emitEvent("pearl:updated", { pearlId: id, pearl: updated });
		return ctx.json({ pearl: updated, session, resumed: true });
	}

	const handoverMatch = path.match(/^\/api\/pearls\/([^/]+)\/handover$/);
	if (method === "POST" && handoverMatch?.[1]) {
		const id = decodeURIComponent(handoverMatch[1]);
		let body: { note?: string; role?: string } = {};
		try {
			body = (await req.json()) as { note?: string; role?: string };
		} catch {
			// optional body
		}
		const current = await ctx.pearls.get(id);
		const comments = await ctx.pearls.listComments(id).catch(() => []);
		const moleculeId = current.parent || current.id;
		const wt = ctx.worktrees?.get(moleculeId);
		const cwd = wt && wt.status === "active" && existsSync(wt.path) ? wt.path : ctx.brainRootDir;

		const recentCommits = spawnSync("git", ["log", "-5", "--oneline"], { cwd, encoding: "utf-8" });
		const gitStatus = spawnSync("git", ["status", "--short"], { cwd, encoding: "utf-8" });
		const recentComments = comments
			.slice(-5)
			.map((c) => `- [${c.author}] ${c.content}`)
			.join("\n");

		const recapParts = [
			body.note?.trim() ? `Operator handover note:\n${body.note.trim()}` : "",
			recentComments ? `Recent audit log:\n${recentComments}` : "",
			recentCommits.status === 0 && recentCommits.stdout.trim()
				? `Recent commits:\n${recentCommits.stdout.trim()}`
				: "",
			gitStatus.status === 0 && gitStatus.stdout.trim()
				? `Working tree status:\n${gitStatus.stdout.trim()}`
				: "",
		].filter(Boolean);
		const handoverRecap = recapParts.join("\n\n") || "Fresh session handover requested.";

		const targetRole = body.role?.trim() || current.assignee || "worker";

		// Persist handover_recap BEFORE requeuing/enqueuing so the next worker always sees it
		const updated = await ctx.pearls.update(id, {
			status: "open",
			assignee: targetRole,
			context: {
				...(current.context || {}),
				handover_recap: handoverRecap,
			},
		});

		ctx.queue.clearSession(id);
		const ticket = body.role?.trim()
			? ctx.queue.reassign(id, targetRole, "handover")
			: ctx.queue.requeue(id, "handover");
		if (!ticket) {
			ctx.queue.enqueue(id, current.priority, targetRole);
		}
		await ctx.pearls.addComment(
			id,
			`Session handover prepared for role "${targetRole}" (previous session cleared; fresh session will receive recap).`,
		);
		ctx.conductor.emitEvent("ticket:queued", { pearlId: id, role: targetRole });
		ctx.conductor.emitEvent("pearl:updated", { pearlId: id, pearl: updated });
		return ctx.json({ pearl: updated, handoverRecap, handedOver: true });
	}

	const proofMatch = path.match(/^\/api\/pearls\/([^/]+)\/proof$/);
	if (method === "POST" && proofMatch?.[1]) {
		const id = decodeURIComponent(proofMatch[1]);
		const body = (await req.json()) as {
			kind?: "command" | "file" | "pr" | "manual";
			label?: string;
			status?: "pass" | "fail";
			command?: string;
			output?: string;
			url?: string;
			recordedBy?: string;
		};
		if (!body.label?.trim()) {
			return ctx.json({ error: "Missing required field: label" }, 400);
		}
		const current = await ctx.pearls.get(id);
		const existingCtx = current.context || {};
		const existingProofs = Array.isArray(existingCtx.proofs)
			? [...(existingCtx.proofs as Array<Record<string, unknown>>)]
			: [];
		const artifact = {
			kind: body.kind || "manual",
			label: body.label.trim(),
			status: body.status === "fail" ? "fail" : "pass",
			command: body.command,
			output: body.output?.slice(0, 4000),
			url: body.url,
			recorded_by: body.recordedBy || "human",
			recorded_at: new Date().toISOString(),
		};
		existingProofs.push(artifact);
		const updated = await ctx.pearls.update(id, {
			context: { ...existingCtx, proofs: existingProofs },
		});
		await ctx.pearls.addComment(
			id,
			`Proof recorded [${artifact.status.toUpperCase()}] (${artifact.kind}): ${artifact.label}`,
		);
		ctx.conductor.emitEvent("pearl:updated", { pearlId: id, pearl: updated });
		return ctx.json({ pearl: updated, proof: artifact }, 201);
	}

	const runProofsMatch = path.match(/^\/api\/pearls\/([^/]+)\/proofs\/run$/);
	if (method === "POST" && runProofsMatch?.[1]) {
		const id = decodeURIComponent(runProofsMatch[1]);
		const current = await ctx.pearls.get(id);
		const existingCtx = current.context || {};
		const reqProofs = Array.isArray(existingCtx.required_proofs)
			? (existingCtx.required_proofs as Array<{ kind: string; label: string; command?: string }>)
			: [];
		const commandProofs = reqProofs.filter((p) => p.kind === "command" && p.command?.trim());
		const moleculeId = current.parent || current.id;
		const wt = ctx.worktrees?.get(moleculeId);
		const cwd = wt && wt.status === "active" && existsSync(wt.path) ? wt.path : ctx.brainRootDir;

		const existingProofs = Array.isArray(existingCtx.proofs)
			? [...(existingCtx.proofs as Array<Record<string, unknown>>)]
			: [];
		const executed: Array<Record<string, unknown>> = [];

		for (const cp of commandProofs) {
			const res = spawnSync(cp.command!, {
				cwd,
				shell: true,
				encoding: "utf-8",
				timeout: 60_000,
			});
			const combined = `${res.stdout || ""}${res.stderr ? `\n${res.stderr}` : ""}`.trim();
			const artifact = {
				kind: "command",
				label: cp.label,
				status: res.status === 0 ? "pass" : "fail",
				command: cp.command,
				output: combined.slice(0, 4000),
				recorded_by: "runner",
				recorded_at: new Date().toISOString(),
			};
			existingProofs.push(artifact);
			executed.push(artifact);
		}

		const updated = await ctx.pearls.update(id, {
			context: { ...existingCtx, proofs: existingProofs },
		});
		if (executed.length > 0) {
			await ctx.pearls.addComment(
				id,
				`Executed ${executed.length} command proof(s): ${executed.map((e) => `${e.label}=${e.status}`).join(", ")}`,
			);
		}
		ctx.conductor.emitEvent("pearl:updated", { pearlId: id, pearl: updated });
		return ctx.json({ pearl: updated, executed });
	}

	return null;
}

export async function handlePearlRoutes(
	ctx: PearlRouteContext,
	req: Request,
	url: URL,
	path: string,
	method: string,
): Promise<Response | null> {
	return (
		(await handlePearlReadWriteRoutes(ctx, req, url, path, method)) ??
		(await handlePearlActionRoutes(ctx, req, path, method))
	);
}
