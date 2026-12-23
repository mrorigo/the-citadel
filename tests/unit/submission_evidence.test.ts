import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	captureGitHead,
	computeGitDelta,
	validateSubmissionEvidence,
} from "../../src/core/submission-evidence";

describe("Submission Evidence Guardrail", () => {
	const dirs: string[] = [];

	afterEach(() => {
		for (const d of dirs.splice(0)) {
			rmSync(d, { recursive: true, force: true });
		}
	});

	function makeGitRepo(): string {
		const dir = mkdtempSync(join(tmpdir(), "citadel-evidence-"));
		dirs.push(dir);
		spawnSync("git", ["init"], { cwd: dir });
		spawnSync("git", ["config", "user.email", "test@citadel.dev"], { cwd: dir });
		spawnSync("git", ["config", "user.name", "Test"], { cwd: dir });
		writeFileSync(join(dir, "README.md"), "seed\n");
		spawnSync("git", ["add", "."], { cwd: dir });
		spawnSync("git", ["commit", "-m", "seed"], { cwd: dir });
		return dir;
	}

	it("rejects writable worker no-op submission with 0 commits and clean tree", () => {
		const repo = makeGitRepo();
		const headBefore = captureGitHead(repo);
		const ev = {
			pearlId: "prl-1",
			workspacePath: repo,
			headBefore,
			isReadOnly: false,
			toolCallsCount: 0,
			startedAt: Date.now(),
		};

		const denied = validateSubmissionEvidence(ev, { summary: "Done." });
		expect(denied.ok).toBe(false);
		expect(denied.reason).toContain("no file changes or commits");

		// Explicit noChangesRequired opt-out with rationale is allowed
		const optOut = validateSubmissionEvidence(ev, {
			summary: "Verified that the requested behavior was already implemented in commit abc123.",
			noChangesRequired: true,
		});
		expect(optOut.ok).toBe(true);

		// Creating a file satisfies evidence
		writeFileSync(join(repo, "feature.ts"), "export const ok = true;\n");
		const allowed = validateSubmissionEvidence(ev, { summary: "Implemented feature.ts" });
		expect(allowed.ok).toBe(true);
		expect(computeGitDelta(repo, headBefore)).toContain("feature.ts");
	});

	it("rejects read-only role with 0 tool calls and trivial summary", () => {
		const ev = {
			pearlId: "prl-2",
			workspacePath: "/tmp",
			headBefore: null,
			isReadOnly: true,
			toolCallsCount: 0,
			startedAt: Date.now(),
		};

		expect(validateSubmissionEvidence(ev, { summary: "Done." }).ok).toBe(false);
		expect(
			validateSubmissionEvidence(
				{ ...ev, toolCallsCount: 2 },
				{ summary: "Inspected SPEC.md and src/." },
			).ok,
		).toBe(true);
	});
});
