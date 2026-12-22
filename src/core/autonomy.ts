import { minimatch } from "minimatch";
import type { RuntimePermissionRequest } from "../runtimes/types";

export interface AutonomyPolicy {
	lightsOut: boolean;
	autoMerge: boolean;
	requireHumanApprovalOn: string[];
	defaultSandboxForLightsOut: boolean;
	sandboxImage: string;
	maxFilesChanged?: number;
	maxLinesChanged?: number;
	maxRejections?: number;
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
