import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { minimatch } from "minimatch";
import { z } from "zod";
import type { ToolContext } from "../core/agent";

const DEFAULT_EXCLUDES = [
	".git",
	"node_modules",
	"dist",
	"build",
	".venv",
	"__pycache__",
	"target",
];

function resolveWorkspacePath(relOrAbsPath: string, toolContext?: ToolContext): string {
	const root = resolve(toolContext?.workspacePath || process.cwd());
	const resolved = resolve(root, relOrAbsPath);
	const rel = relative(root, resolved);
	if (rel.startsWith("..") || rel === "..") {
		throw new Error(`Path '${relOrAbsPath}' escapes workspace root (${root})`);
	}
	return resolved;
}

export const readFileTool = {
	name: "read_file",
	description:
		"Read a text file in the workspace with 1-based line numbers. Optionally specify start_line and end_line.",
	schema: z.object({
		path: z.string().describe("Relative path to the file inside the workspace"),
		start_line: z.number().int().min(1).optional().describe("First line to read (1-based, inclusive)"),
		end_line: z.number().int().min(1).optional().describe("Last line to read (1-based, inclusive)"),
	}),
	handler: async (
		args: { path: string; start_line?: number; end_line?: number },
		toolContext?: ToolContext,
	) => {
		const fullPath = resolveWorkspacePath(args.path, toolContext);
		if (!existsSync(fullPath)) {
			return { success: false, error: `File not found: ${args.path}` };
		}
		const content = readFileSync(fullPath, "utf-8");
		const lines = content.split("\n");
		const start = Math.max(1, args.start_line ?? 1);
		const end = Math.min(lines.length, args.end_line ?? Math.min(lines.length, start + 499));
		const slice = lines
			.slice(start - 1, end)
			.map((line, idx) => `${start + idx}: ${line}`)
			.join("\n");
		return {
			success: true,
			path: args.path,
			total_lines: lines.length,
			showing: `${start}-${end}`,
			content: slice,
		};
	},
};

export const writeFileTool = {
	name: "write_file",
	description:
		"Create or overwrite a file inside the workspace. Parent directories are created automatically.",
	schema: z.object({
		path: z.string().describe("Relative path to the file inside the workspace"),
		content: z.string().describe("Full file contents to write"),
	}),
	handler: async (args: { path: string; content: string }, toolContext?: ToolContext) => {
		const fullPath = resolveWorkspacePath(args.path, toolContext);
		mkdirSync(dirname(fullPath), { recursive: true });
		writeFileSync(fullPath, args.content, "utf-8");
		return {
			success: true,
			path: args.path,
			bytes: Buffer.byteLength(args.content, "utf-8"),
		};
	},
};

export const editFileTool = {
	name: "edit_file",
	description:
		"Make a surgical search-and-replace edit in an existing file. Target must match existing text exactly.",
	schema: z.object({
		path: z.string().describe("Relative path to the file inside the workspace"),
		target: z.string().describe("Exact existing text to replace"),
		replacement: z.string().describe("Replacement text"),
		replace_all: z
			.boolean()
			.optional()
			.default(false)
			.describe("Replace all occurrences (default: false; fails if target appears multiple times)"),
	}),
	handler: async (
		args: { path: string; target: string; replacement: string; replace_all?: boolean },
		toolContext?: ToolContext,
	) => {
		const fullPath = resolveWorkspacePath(args.path, toolContext);
		if (!existsSync(fullPath)) {
			return { success: false, error: `File not found: ${args.path}` };
		}
		const content = readFileSync(fullPath, "utf-8");
		if (!content.includes(args.target)) {
			return {
				success: false,
				error: `Target text not found in ${args.path}. Read the file first to verify exact whitespace.`,
			};
		}
		const parts = content.split(args.target);
		const occurrences = parts.length - 1;
		if (occurrences > 1 && !args.replace_all) {
			return {
				success: false,
				error: `Target matched ${occurrences} times in ${args.path}. Include more surrounding context or set replace_all: true.`,
			};
		}
		const updated = args.replace_all
			? parts.join(args.replacement)
			: content.replace(args.target, () => args.replacement);
		writeFileSync(fullPath, updated, "utf-8");
		return {
			success: true,
			path: args.path,
			replacements: args.replace_all ? occurrences : 1,
		};
	},
};

export const listFilesTool = {
	name: "list_files",
	description:
		"List files in the workspace (optionally filtered by subdirectory and glob pattern), excluding .git and node_modules.",
	schema: z.object({
		path: z.string().optional().default(".").describe("Subdirectory to list (default: '.')"),
		pattern: z.string().optional().describe("Optional glob filter (e.g. '**/*.ts')"),
		max_results: z.number().int().min(1).max(1000).optional().default(200),
	}),
	handler: async (
		args: { path?: string; pattern?: string; max_results?: number },
		toolContext?: ToolContext,
	) => {
		const root = resolve(toolContext?.workspacePath || process.cwd());
		const startDir = resolveWorkspacePath(args.path || ".", toolContext);
		if (!existsSync(startDir)) {
			return { success: false, error: `Directory not found: ${args.path || "."}` };
		}

		const results: string[] = [];
		const limit = args.max_results ?? 200;

		const walk = (dir: string) => {
			if (results.length >= limit) return;
			const entries = readdirSync(dir, { withFileTypes: true });
			for (const entry of entries) {
				if (results.length >= limit) return;
				if (DEFAULT_EXCLUDES.includes(entry.name)) continue;
				const full = join(dir, entry.name);
				const rel = relative(root, full);
				if (entry.isDirectory()) {
					walk(full);
				} else if (!args.pattern || minimatch(rel, args.pattern, { dot: true, matchBase: true })) {
					results.push(rel);
				}
			}
		};

		if (statSync(startDir).isDirectory()) {
			walk(startDir);
		} else {
			results.push(relative(root, startDir));
		}

		return {
			success: true,
			count: results.length,
			truncated: results.length >= limit,
			files: results.sort(),
		};
	},
};

export const grepSearchTool = {
	name: "grep_search",
	description:
		"Search for a text or regex pattern across files in the workspace. Returns matching file paths, line numbers, and lines.",
	schema: z.object({
		pattern: z.string().describe("Text or regular expression to search for"),
		path: z.string().optional().default(".").describe("Subdirectory or file to search (default: '.')"),
		glob: z.string().optional().describe("Optional file glob (e.g. '*.ts')"),
		max_results: z.number().int().min(1).max(200).optional().default(50),
	}),
	handler: async (
		args: { pattern: string; path?: string; glob?: string; max_results?: number },
		toolContext?: ToolContext,
	) => {
		const root = resolve(toolContext?.workspacePath || process.cwd());
		const searchTarget = resolveWorkspacePath(args.path || ".", toolContext);
		const limit = args.max_results ?? 50;

		const rgArgs = [
			"--line-number",
			"--no-heading",
			"--color=never",
			"--max-count",
			String(limit),
			...DEFAULT_EXCLUDES.flatMap((ex) => ["--glob", `!${ex}/**`]),
		];
		if (args.glob) rgArgs.push("--glob", args.glob);
		rgArgs.push(args.pattern, searchTarget);

		const rg = spawnSync("rg", rgArgs, { cwd: root, encoding: "utf-8", timeout: 10_000 });
		if (!rg.error && (rg.status === 0 || rg.status === 1)) {
			const lines = (rg.stdout || "")
				.split("\n")
				.filter((l) => l.length > 0)
				.slice(0, limit)
				.map((l) => (l.startsWith(`${root}/`) ? l.slice(root.length + 1) : l));
			return { success: true, count: lines.length, matches: lines };
		}

		// Pure-JS fallback when ripgrep is not installed
		const regex = new RegExp(args.pattern);
		const matches: string[] = [];
		const walk = (dir: string) => {
			if (matches.length >= limit) return;
			for (const entry of readdirSync(dir, { withFileTypes: true })) {
				if (matches.length >= limit) return;
				if (DEFAULT_EXCLUDES.includes(entry.name)) continue;
				const full = join(dir, entry.name);
				const rel = relative(root, full);
				if (entry.isDirectory()) {
					walk(full);
				} else if (!args.glob || minimatch(rel, args.glob, { dot: true, matchBase: true })) {
					try {
						const content = readFileSync(full, "utf-8");
						const fileLines = content.split("\n");
						for (let i = 0; i < fileLines.length && matches.length < limit; i++) {
							if (regex.test(fileLines[i] || "")) {
								matches.push(`${rel}:${i + 1}:${fileLines[i]}`);
							}
						}
					} catch {
						// skip binary/unreadable files
					}
				}
			}
		};
		if (existsSync(searchTarget) && statSync(searchTarget).isDirectory()) {
			walk(searchTarget);
		}
		return { success: true, count: matches.length, matches };
	},
};

export const nativeFsTools = [
	readFileTool,
	writeFileTool,
	editFileTool,
	listFilesTool,
	grepSearchTool,
];
