import { minimatch } from "minimatch";
import type { RuntimePermissionRequest } from "../runtimes/types";

export type AutonomyPresetName =
	| "strict-review"
	| "trusted-local"
	| "lights-out-safe"
	| "remote-worker-sandboxed";

export interface AutonomyPolicy {
	preset?: AutonomyPresetName;
	lightsOut: boolean;
	autoMerge: boolean;
	requireHumanApprovalOn: string[];
	defaultSandboxForLightsOut: boolean;
	sandboxImage: string;
	maxFilesChanged?: number;
	maxLinesChanged?: number;
	maxRejections?: number;
	maxCostUsdPerTicket?: number;
	maxCostUsdPerMolecule?: number;
	maxTokensPerMolecule?: number;
	preferredRuntime?: "ai-sdk" | "acp" | "docker-sandbox" | "remote";
}

export const DEFAULT_AUTONOMY_POLICY: AutonomyPolicy = {
	lightsOut: false,
	autoMerge: false,
	requireHumanApprovalOn: ["**/auth/**", "**/billing/**", "**/migrations/**"],
	defaultSandboxForLightsOut: true,
	sandboxImage: "citadel-sandbox:latest",
	maxFilesChanged: 25,
	maxLinesChanged: 1000,
	maxRejections: 2,
};

export const AUTONOMY_PRESETS: Record<
	AutonomyPresetName,
	{ label: string; description: string; policy: Partial<AutonomyPolicy> }
> = {
	"strict-review": {
		label: "Strict Review",
		description: "Human approval on all PRs, tight diff fences, and extra protected paths.",
		policy: {
			lightsOut: false,
			autoMerge: false,
			maxFilesChanged: 15,
			maxLinesChanged: 500,
			maxRejections: 2,
			requireHumanApprovalOn: [
				"**/auth/**",
				"**/billing/**",
				"**/migrations/**",
				"**/.github/**",
				"**/package.json",
			],
		},
	},
	"trusted-local": {
		label: "Trusted Local",
		description: "Generous diff fences for fast local iteration; still requires human merge.",
		policy: {
			lightsOut: false,
			autoMerge: false,
			maxFilesChanged: 40,
			maxLinesChanged: 2000,
			maxRejections: 3,
			requireHumanApprovalOn: ["**/auth/**", "**/billing/**", "**/migrations/**"],
		},
	},
	"lights-out-safe": {
		label: "Lights-Out Safe",
		description: "Docker-sandboxed autonomous execution with auto-merge for small, safe diffs.",
		policy: {
			lightsOut: true,
			autoMerge: true,
			defaultSandboxForLightsOut: true,
			maxFilesChanged: 20,
			maxLinesChanged: 800,
			maxRejections: 2,
			requireHumanApprovalOn: [
				"**/auth/**",
				"**/billing/**",
				"**/migrations/**",
				"**/.github/**",
			],
		},
	},
	"remote-worker-sandboxed": {
		label: "Remote Worker Sandboxed",
		description: "Targets remote runners with sandboxed execution and human merge gate.",
		policy: {
			lightsOut: true,
			autoMerge: false,
			defaultSandboxForLightsOut: true,
			maxFilesChanged: 25,
			maxLinesChanged: 1000,
			maxRejections: 2,
			preferredRuntime: "remote",
			requireHumanApprovalOn: ["**/auth/**", "**/billing/**", "**/migrations/**"],
		},
	},
};

export interface EffectiveAutonomyPolicy {
	preset: AutonomyPresetName | "custom";
	policy: AutonomyPolicy;
	summary: string;
}

export function resolveEffectiveAutonomyPolicy(
	configPolicy?: Partial<AutonomyPolicy>,
	overridePreset?: string,
): EffectiveAutonomyPolicy {
	const candidate = (overridePreset || configPolicy?.preset) as AutonomyPresetName | undefined;
	const validPreset = candidate && candidate in AUTONOMY_PRESETS ? candidate : undefined;
	const presetDefaults = validPreset ? AUTONOMY_PRESETS[validPreset].policy : {};

	const policy: AutonomyPolicy = {
		...DEFAULT_AUTONOMY_POLICY,
		...presetDefaults,
		...(overridePreset ? {} : configPolicy || {}),
		preset: validPreset,
	};

	const parts = [
		validPreset ? AUTONOMY_PRESETS[validPreset].label : "Custom",
		policy.lightsOut ? "lights-out" : "supervised",
		policy.autoMerge ? "auto-merge" : "manual-merge",
		`≤${policy.maxFilesChanged ?? 25} files / ≤${policy.maxLinesChanged ?? 1000} lines`,
	];
	return {
		preset: validPreset ?? "custom",
		policy,
		summary: parts.join(" · "),
	};
}

export interface AutonomyEvaluation {
	requiresHumanApproval: boolean;
	matchedFiles: string[];
	canAutoMerge: boolean;
	reason: string;
}

export function evaluateAutonomyPolicy(
	changedFiles: string[],
	policy: Partial<AutonomyPolicy> = {},
	ciPassing = true,
	diffStats?: { linesChanged?: number },
): AutonomyEvaluation {
	const merged: AutonomyPolicy = { ...DEFAULT_AUTONOMY_POLICY, ...policy };
	const matchedFiles = changedFiles.filter((file) =>
		merged.requireHumanApprovalOn.some((pattern) =>
			minimatch(file, pattern, { dot: true, matchBase: true }),
		),
	);

	if (matchedFiles.length > 0) {
		return {
			requiresHumanApproval: true,
			matchedFiles,
			canAutoMerge: false,
			reason: `Changes touch protected paths: ${matchedFiles.join(", ")}`,
		};
	}

	if (merged.maxFilesChanged && changedFiles.length > merged.maxFilesChanged) {
		return {
			requiresHumanApproval: true,
			matchedFiles: changedFiles,
			canAutoMerge: false,
			reason: `Diff exceeds maxFilesChanged fence (${changedFiles.length} > ${merged.maxFilesChanged})`,
		};
	}

	if (
		merged.maxLinesChanged &&
		diffStats?.linesChanged !== undefined &&
		diffStats.linesChanged > merged.maxLinesChanged
	) {
		return {
			requiresHumanApproval: true,
			matchedFiles: changedFiles,
			canAutoMerge: false,
			reason: `Diff exceeds maxLinesChanged fence (${diffStats.linesChanged} > ${merged.maxLinesChanged})`,
		};
	}

	if (!ciPassing) {
		return {
			requiresHumanApproval: true,
			matchedFiles: [],
			canAutoMerge: false,
			reason: "CI checks are not passing",
		};
	}

	if (!merged.autoMerge) {
		return {
			requiresHumanApproval: true,
			matchedFiles: [],
			canAutoMerge: false,
			reason: "Auto-merge is disabled in autonomy policy",
		};
	}

	return {
		requiresHumanApproval: false,
		matchedFiles: [],
		canAutoMerge: true,
		reason: "All checks passed and no protected paths were modified",
	};
}

export function evaluatePermissionPolicy(
	req: RuntimePermissionRequest,
	policy: Partial<AutonomyPolicy> = {},
): { decision: "allow" | "deny" | "needs_human" } {
	const merged: AutonomyPolicy = { ...DEFAULT_AUTONOMY_POLICY, ...policy };
	const paths = req.paths || [];

	const touchesProtected = paths.some((p) =>
		merged.requireHumanApprovalOn.some((pattern) =>
			minimatch(p, pattern, { dot: true, matchBase: true }),
		),
	);

	if (touchesProtected) {
		return { decision: "needs_human" };
	}

	return { decision: "allow" };
}

export interface BudgetFenceEvaluation {
	exceeded: boolean;
	metric?: "ticket_cost" | "molecule_cost" | "molecule_tokens";
	current?: number;
	limit?: number;
	reason?: string;
}

export function evaluateBudgetFence(
	usage: { ticketCostUsd: number; moleculeCostUsd: number; moleculeUsedTokens: number },
	policy: Partial<AutonomyPolicy> = {},
): BudgetFenceEvaluation {
	if (
		typeof policy.maxCostUsdPerTicket === "number" &&
		policy.maxCostUsdPerTicket > 0 &&
		usage.ticketCostUsd >= policy.maxCostUsdPerTicket
	) {
		return {
			exceeded: true,
			metric: "ticket_cost",
			current: usage.ticketCostUsd,
			limit: policy.maxCostUsdPerTicket,
			reason: `Ticket spend ($${usage.ticketCostUsd.toFixed(4)}) reached budget cap ($${policy.maxCostUsdPerTicket.toFixed(2)})`,
		};
	}

	if (
		typeof policy.maxCostUsdPerMolecule === "number" &&
		policy.maxCostUsdPerMolecule > 0 &&
		usage.moleculeCostUsd >= policy.maxCostUsdPerMolecule
	) {
		return {
			exceeded: true,
			metric: "molecule_cost",
			current: usage.moleculeCostUsd,
			limit: policy.maxCostUsdPerMolecule,
			reason: `Molecule spend ($${usage.moleculeCostUsd.toFixed(4)}) reached budget cap ($${policy.maxCostUsdPerMolecule.toFixed(2)})`,
		};
	}

	if (
		typeof policy.maxTokensPerMolecule === "number" &&
		policy.maxTokensPerMolecule > 0 &&
		usage.moleculeUsedTokens >= policy.maxTokensPerMolecule
	) {
		return {
			exceeded: true,
			metric: "molecule_tokens",
			current: usage.moleculeUsedTokens,
			limit: policy.maxTokensPerMolecule,
			reason: `Molecule token usage (${usage.moleculeUsedTokens.toLocaleString()}) reached budget cap (${policy.maxTokensPerMolecule.toLocaleString()})`,
		};
	}

	return { exceeded: false };
}
