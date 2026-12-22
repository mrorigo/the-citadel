import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolContext } from "../../src/core/agent";
import {
	editFileTool,
	grepSearchTool,
	listFilesTool,
	readFileTool,
	writeFileTool,
} from "../../src/tools/fs";
import { runCommandTool } from "../../src/tools/shell";

describe("Native worktree-scoped FS & shell tools", () => {
	let workspaceDir: string;
	let ctx: ToolContext;

	beforeEach(() => {
		workspaceDir = realpathSync(mkdtempSync(join(tmpdir(), "citadel-fs-tools-")));
		ctx = {
			toolCallId: "tc-1",
			messages: [],
			workspacePath: workspaceDir,
		};
	});

	afterEach(() => {
		rmSync(workspaceDir, { recursive: true, force: true });
	});

	test("write_file, read_file (with line ranges), and edit_file work inside workspacePath", async () => {
		const w = await writeFileTool.handler(
			{ path: "src/hello.ts", content: "const a = 1;\nconst b = 2;\nconst c = 3;\n" },
			ctx,
		);
		expect(w.success).toBe(true);

		const r = await readFileTool.handler({ path: "src/hello.ts", start_line: 2, end_line: 3 }, ctx);
		expect(r.success).toBe(true);
		expect(r.content).toContain("2: const b = 2;");
		expect(r.content).toContain("3: const c = 3;");

		const e = await editFileTool.handler(
			{ path: "src/hello.ts", target: "const b = 2;", replacement: "const b = 42;" },
			ctx,
		);
		expect(e.success).toBe(true);

		const r2 = await readFileTool.handler({ path: "src/hello.ts" }, ctx);
		expect(r2.content).toContain("const b = 42;");
	});

	test("blocks path traversal outside workspacePath", async () => {
		await expect(readFileTool.handler({ path: "../outside.txt" }, ctx)).rejects.toThrow(
			/escapes workspace root/,
		);
	});

	test("list_files excludes node_modules and grep_search finds matches", async () => {
		mkdirSync(join(workspaceDir, "node_modules/pkg"), { recursive: true });
		writeFileSync(join(workspaceDir, "node_modules/pkg/index.js"), "needle");
		await writeFileTool.handler({ path: "src/app.ts", content: "export const needle = 123;\n" }, ctx);

		const listed = await listFilesTool.handler({ path: "." }, ctx);
		expect(listed.success).toBe(true);
		expect(listed.files).toEqual(["src/app.ts"]);

		const found = await grepSearchTool.handler({ pattern: "needle" }, ctx);
		expect(found.success).toBe(true);
		expect(found.count).toBe(1);
		expect(found.matches?.[0]).toContain("src/app.ts:1:");
	});

	test("run_command executes inside toolContext.workspacePath", async () => {
		const res = await runCommandTool.handler({ command: "pwd" }, ctx);
		expect(res.success).toBe(true);
		expect(res.stdout).toBe(workspaceDir);
	});
});
