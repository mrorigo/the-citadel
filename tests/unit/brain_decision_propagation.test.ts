import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrainIndex } from "../../src/core/brain";
import { BrainProvider, resolveInstructionFile } from "../../src/core/instruction";
import { formatHumanDecisionsSection, formatHumanFollowUpsSection } from "../../src/services/conductor";

describe("Brain & Human Decision Propagation", () => {
	let rootDir: string;
	let repoDir: string;
	let worktreeDir: string;

	beforeEach(() => {
		rootDir = mkdtempSync(join(tmpdir(), "citadel-brain-wt-"));
		repoDir = join(rootDir, "main-repo");
		worktreeDir = join(rootDir, "worktree-copy");
		mkdirSync(join(repoDir, ".citadel", "instructions"), { recursive: true });
		mkdirSync(worktreeDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(rootDir, { recursive: true, force: true });
	});

	test("BrainProvider falls back to projectRoot when workspacePath is a worktree without .citadel/brain", async () => {
		const brain = new BrainIndex(repoDir);
		try {
			brain.recordDecision({
				title: "Raise workspace MSRV to Rust 1.100",
				question: "Should we raise workspace MSRV to Rust 1.100 for tsrs compatibility?",
				chosenOption: "raise-msrv",
				resolvedBy: "human",
				pearlId: "prl-0c8790",
				tags: ["decision", "rust"],
			});
		} finally {
			brain.close();
		}

		const provider = new BrainProvider();
		const instructions = await provider.getInstructions({
			role: "gatekeeper",
			pearlId: "prl-0c8790",
			labels: ["rust"],
			workspacePath: worktreeDir,
			projectRoot: repoDir,
			context: {
				pearl: {
					title: "Implement pinned TypeScript provider adapter",
					description: "Requires tsrs 7.1.0 compatibility and Rust MSRV handling.",
				},
			},
		});

		expect(instructions).not.toBeNull();
		expect(instructions).toContain("# PROJECT BRAIN (Scoped Memory)");
		expect(instructions).toContain("Raise workspace MSRV to Rust 1.100");
		expect(instructions).toContain("raise-msrv");
	});

	test("resolveInstructionFile prefers projectRoot/.citadel/instructions when running in a worktree", () => {
		const rolePath = join(repoDir, ".citadel", "instructions", "role-gatekeeper.md");
		writeFileSync(rolePath, "# Custom Gatekeeper Instructions\n", "utf-8");

		const resolved = resolveInstructionFile("role-gatekeeper.md", worktreeDir, repoDir);
		expect(resolved).toBe(rolePath);
	});

	test("formatHumanDecisionsSection formats architectural decisions and filters operational retries", () => {
		const section = formatHumanDecisionsSection({
			decisions: [
				{
					option_id: "retry",
					resolved_by: "human",
					resolved_at: "2026-12-28T10:00:00.000Z",
				},
				{
					option_id: "raise-msrv",
					resolved_by: "human",
					resolved_at: "2026-12-29T04:01:20.589Z",
				},
				{
					option_id: "raise-to-1100",
					option_label: "Raise workspace MSRV to 1.100",
					question: "Which MSRV should this ticket target?",
					resolved_by: "human",
					resolved_at: "2026-12-29T04:32:11.787Z",
				},
				{
					free_text: "Rust 1.100 has been decided!",
					resolved_by: "human",
					resolved_at: "2026-12-29T04:46:24.466Z",
				},
			],
		});

		expect(section).toContain("## Human Decisions (Authoritative)");
		expect(section).not.toContain("retry");
		expect(section).toContain("raise-msrv");
		expect(section).toContain("Which MSRV should this ticket target?");
		expect(section).toContain("raise-to-1100 — Raise workspace MSRV to 1.100");
		expect(section).toContain("Rust 1.100 has been decided!");
	});

	test("formatHumanDecisionsSection returns empty string when only operational decisions exist", () => {
		const section = formatHumanDecisionsSection({
			decisions: [
				{ option_id: "retry", resolved_by: "human" },
				{ option_id: "requeue", resolved_by: "human" },
			],
		});
		expect(section).toBe("");
	});

	test("formatHumanFollowUpsSection renders follow_ups history and deduplicates follow_up_message", () => {
		const section = formatHumanFollowUpsSection({
			follow_ups: [
				{
					author: "human",
					message: "Skip Linux and Windows native builds for now.",
					created_at: "2026-12-29T14:00:00.000Z",
				},
			],
			follow_up_message: "Skip Linux and Windows native builds for now.",
		});
		expect(section).toContain("## Human Follow-Up Guidance (Authoritative)");
		expect(section).toContain("Skip Linux and Windows native builds for now.");
		expect(section.match(/Skip Linux and Windows/g)?.length).toBe(1);
	});
});
