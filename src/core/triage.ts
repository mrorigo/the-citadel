import type { Pearl } from "./pearls";

export interface TriageHistoryEntry {
	attempt: number;
	trigger: "worker_failed" | "max_rejections";
	role: string;
	decision: "reopen_with_guidance" | "escalate_human" | "fallback_escalate";
	diagnosis: string;
	guidance?: string;
	added_files?: string[];
	resolved_at: string;
}

export interface TriagePolicyConfig {
	triageRole?: string;
	maxTriageAttempts?: number;
}

export interface ResolvedTriagePolicy {
	enabled: boolean;
	role: string;
	maxAttempts: number;
}

const NON_TRIAGEABLE_LABELS = new Set([
	"step:verify_phase",
	"step:plan_phase",
	"tag:planning",
	"phase:gate",
	"type:goal",
]);

const NON_TRIAGEABLE_ASSIGNEES = new Set(["architect", "integrator", "gatekeeper"]);

export function resolveTriagePolicy(
	pearl: Pick<Pearl, "assignee" | "labels" | "context">,
	config?: TriagePolicyConfig,
): ResolvedTriagePolicy {
	const ctx = (pearl.context || {}) as Record<string, unknown>;
	const labels = pearl.labels || [];

	// Never triage planning/audit/gate/integrator/architect tickets or a ticket already in triage.
	if (ctx.triage_pending === true) {
		return { enabled: false, role: "architect", maxAttempts: 0 };
	}
	if (pearl.assignee && NON_TRIAGEABLE_ASSIGNEES.has(pearl.assignee)) {
		return { enabled: false, role: "architect", maxAttempts: 0 };
	}
	if (labels.some((l) => NON_TRIAGEABLE_LABELS.has(l))) {
		return { enabled: false, role: "architect", maxAttempts: 0 };
	}

	const role =
		typeof ctx.triage_role === "string" && ctx.triage_role.trim()
			? ctx.triage_role.trim()
			: config?.triageRole?.trim() || "architect";

	const rawMax =
		typeof ctx.max_triage_attempts === "number" && Number.isFinite(ctx.max_triage_attempts)
			? ctx.max_triage_attempts
			: typeof config?.maxTriageAttempts === "number" && Number.isFinite(config.maxTriageAttempts)
				? config.maxTriageAttempts
				: 1;

	const maxAttempts = Math.max(0, Math.min(3, Math.floor(rawMax)));
	return {
		enabled: maxAttempts > 0,
		role,
		maxAttempts,
	};
}

export function shouldRouteToTriage(
	pearl: Pick<Pearl, "assignee" | "labels" | "context">,
	config?: TriagePolicyConfig,
): { route: boolean; role: string; attempt: number; maxAttempts: number } {
	const policy = resolveTriagePolicy(pearl, config);
	const ctx = (pearl.context || {}) as Record<string, unknown>;
	const currentCount = Number(ctx.triage_count || 0);
	const nextAttempt = currentCount + 1;

	if (!policy.enabled || currentCount >= policy.maxAttempts) {
		return {
			route: false,
			role: policy.role,
			attempt: currentCount,
			maxAttempts: policy.maxAttempts,
		};
	}

	return {
		route: true,
		role: policy.role,
		attempt: nextAttempt,
		maxAttempts: policy.maxAttempts,
	};
}

export function getLatestTriageEntry(
	pearl: Pick<Pearl, "context">,
): TriageHistoryEntry | undefined {
	const ctx = (pearl.context || {}) as Record<string, unknown>;
	const history = Array.isArray(ctx.triage_history)
		? (ctx.triage_history as TriageHistoryEntry[])
		: [];
	return history.length > 0 ? history[history.length - 1] : undefined;
}

export function formatTriageGuidanceSection(pearl: Pick<Pearl, "context">): string {
	const latest = getLatestTriageEntry(pearl);
	if (!latest || latest.decision !== "reopen_with_guidance") return "";

	const lines = [
		`## Architect Triage Guidance (Attempt ${latest.attempt})`,
		`An architect (${latest.role}) inspected the previous blocker/rejections and diagnosed the root cause:`,
		`- **Diagnosis:** ${latest.diagnosis}`,
	];
	if (latest.guidance?.trim()) {
		lines.push(`- **Required Fix / Guidance:** ${latest.guidance.trim()}`);
	}
	if (latest.added_files && latest.added_files.length > 0) {
		lines.push(
			`- **Expanded Scope (` +
				"`affected_files`" +
				`):** ${latest.added_files.join(", ")}`,
		);
	}
	lines.push(
		"Follow this diagnosis directly. Do NOT repeat the prior stalled approach.",
	);
	return `\n\n${lines.join("\n")}`;
}
