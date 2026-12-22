import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RoleProvider, TagProvider, resolveInstructionFile } from "../../src/core/instruction";

describe("Layered Instruction Fallback (Project > User > Built-in Default)", () => {
	let tempRoot: string;
	let projectDir: string;
	let userDir: string;
	let defaultDir: string;
	const origUserEnv = process.env.SISYPHUS_INSTRUCTIONS_DIR;
	const origDefaultEnv = process.env.SISYPHUS_DEFAULT_INSTRUCTIONS_DIR;

	beforeEach(() => {
		tempRoot = mkdtempSync(join(tmpdir(), "citadel-inst-fallback-"));
		projectDir = join(tempRoot, "project");
		userDir = join(tempRoot, "user-instructions");
		defaultDir = join(tempRoot, "default-instructions");

		mkdirSync(join(projectDir, ".citadel", "instructions"), { recursive: true });
		mkdirSync(userDir, { recursive: true });
		mkdirSync(defaultDir, { recursive: true });

		process.env.SISYPHUS_INSTRUCTIONS_DIR = userDir;
		process.env.SISYPHUS_DEFAULT_INSTRUCTIONS_DIR = defaultDir;
	});

	afterEach(() => {
		if (origUserEnv === undefined) delete process.env.SISYPHUS_INSTRUCTIONS_DIR;
		else process.env.SISYPHUS_INSTRUCTIONS_DIR = origUserEnv;

		if (origDefaultEnv === undefined) delete process.env.SISYPHUS_DEFAULT_INSTRUCTIONS_DIR;
		else process.env.SISYPHUS_DEFAULT_INSTRUCTIONS_DIR = origDefaultEnv;

		rmSync(tempRoot, { recursive: true, force: true });
	});

	test("resolves project override first, then user-global, then built-in default", async () => {
		writeFileSync(join(defaultDir, "role-worker.md"), "DEFAULT_WORKER");
		writeFileSync(join(defaultDir, "tag-impact.md"), "DEFAULT_IMPACT");

		const roleProvider = new RoleProvider();
		const tagProvider = new TagProvider();

		// 1. Falls back to built-in default when neither project nor user defines it
		expect(await roleProvider.getInstructions({ role: "worker", workspacePath: projectDir })).toBe(
			"DEFAULT_WORKER",
		);
		expect(
			await tagProvider.getInstructions({
				role: "worker",
				labels: ["tag:impact"],
				workspacePath: projectDir,
			}),
		).toContain("DEFAULT_IMPACT");

		// 2. User-global overrides built-in default
		writeFileSync(join(userDir, "role-worker.md"), "USER_WORKER");
		expect(await roleProvider.getInstructions({ role: "worker", workspacePath: projectDir })).toBe(
			"USER_WORKER",
		);

		// 3. Project-local overrides user-global
		writeFileSync(
			join(projectDir, ".citadel", "instructions", "role-worker.md"),
			"PROJECT_WORKER",
		);
		expect(await roleProvider.getInstructions({ role: "worker", workspacePath: projectDir })).toBe(
			"PROJECT_WORKER",
		);

		expect(resolveInstructionFile("nonexistent.md", projectDir)).toBeNull();
	});
});
