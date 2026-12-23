import { spawnSync } from "node:child_process";

export interface ActiveRunEvidence {
	pearlId: string;
	workspacePath: string;
	headBefore: string | null;
	isReadOnly: boolean;
	toolCallsCount: number;
	startedAt: number;
}

export interface SubmissionCheckResult {
	ok: boolean;
	reason?: string;
}

function runGitRead(cwd: string, args: string[]): string | null {
	const res = spawnSync("git", args, { cwd, encoding: "utf-8" });
	if (res.status !== 0) return null;
	return (res.stdout || "").trim();
}

export function captureGitHead(workspacePath: string): string | null {
	return runGitRead(workspacePath, ["rev-parse", "HEAD"]);
}

export function computeGitDelta(workspacePath: string, headBefore: string | null): string {
	const headNow = captureGitHead(workspacePath);
	if (!headNow) return "Not a Git repository.";

	const commits =
		headBefore && headBefore !== headNow
			? runGitRead(workspacePath, ["log", "--oneline", "--stat", `${headBefore}..${headNow}`]) || ""
			: "";
	const status = runGitRead(workspacePath, ["status", "--short"]) || "";

	const parts: string[] = [];
	if (commits) {
		parts.push(`Commits since run start:\n${commits}`);
	} else {
		parts.push("Commits since run start: 0");
	}
	if (status) {
		parts.push(`Uncommitted changes:\n${status}`);
	} else {
		parts.push("Uncommitted changes: none");
	}
	return parts.join("\n\n");
}

export function validateSubmissionEvidence(
	evidence: ActiveRunEvidence | undefined,
	submission: { summary?: string; output?: unknown; noChangesRequired?: boolean },
): SubmissionCheckResult {
	if (!evidence) return { ok: true };

	const summaryLen = (submission.summary || "").trim().length;
	const hasStructuredOutput =
		submission.output !== undefined &&
		submission.output !== null &&
		(typeof submission.output === "string"
			? submission.output.trim().length >= 80
			: Object.keys(submission.output as Record<string, unknown>).length > 0);

	if (evidence.isReadOnly) {
		if (evidence.toolCallsCount === 0 && summaryLen < 80 && !hasStructuredOutput) {
			return {
				ok: false,
				reason:
					"Submission rejected: read-only role made 0 inspection tool calls and provided a trivial summary. Inspect the workspace and provide a substantive plan/analysis before calling submit_work.",
			};
		}
		return { ok: true };
	}

	if (submission.noChangesRequired && summaryLen >= 20) {
		return { ok: true };
	}

	if (evidence.headBefore) {
		const headNow = captureGitHead(evidence.workspacePath);
		const dirty = runGitRead(evidence.workspacePath, ["status", "--porcelain"]) || "";
		if (headNow === evidence.headBefore && dirty.length === 0) {
			return {
				ok: false,
				reason:
					"Submission rejected: no file changes or commits were detected in the workspace since this run started. Implement and commit the ticket changes before calling submit_work (or pass noChangesRequired: true with a detailed summary if no edits are genuinely needed).",
			};
		}
	}

	return { ok: true };
}
