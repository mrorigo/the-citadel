import { minimatch } from "minimatch";
import { getConfig } from "../config";
import { getProjectContext } from "../services/project-context";

function matchesAnyPattern(path: string, patterns: string[]): boolean {
	for (const pattern of patterns) {
		if (minimatch(path, pattern, { dot: true })) return true;
		if (path.includes(pattern)) return true;
	}
	return false;
}

export async function checkToolPermissions(
	toolName: string,
	args: Record<string, unknown>,
	workspacePath?: string,
): Promise<{ allowed: boolean; error?: string }> {
	const targets: string[] = [];
	if (!args || typeof args !== "object") return { allowed: true };

	if ("paths" in args && Array.isArray(args.paths)) {
		targets.push(...(args.paths as string[]));
	}
	if (args.path && typeof args.path === "string") targets.push(args.path);
	if (args.source && typeof args.source === "string") targets.push(args.source);
	if (args.destination && typeof args.destination === "string") targets.push(args.destination);

	if (targets.length === 0 && !toolName.includes("run_command")) {
		return { allowed: true };
	}

	const cwd = workspacePath || process.cwd();
	const projectContext = await getProjectContext().resolveContext(cwd, cwd);
	const fm = projectContext?.config.frontmatter || {
		ignore: [".git/**", "node_modules/**", ".env", ".DS_Store"],
		forbidden: [".git/**", "node_modules/**"],
		read_only: [],
	};
	const { ignore, read_only, forbidden } = fm;
	const autonomyProtected = getConfig().autonomy?.requireHumanApprovalOn || [];
	const isWrite =
		toolName.includes("write") || toolName.includes("edit") || toolName.includes("delete");
	const isRead =
		toolName.includes("read") || toolName.includes("list") || toolName.includes("search");

	for (const target of targets) {
		if (isWrite && autonomyProtected.length > 0 && matchesAnyPattern(target, autonomyProtected)) {
			return {
				allowed: false,
				error: `Modification of protected path '${target}' requires human approval. Call ask_decision before modifying this file.`,
			};
		}
		if (forbidden && matchesAnyPattern(target, forbidden)) {
			return { allowed: false, error: `Access to '${target}' is FORBIDDEN by AGENTS.md` };
		}
		if (isWrite && read_only && matchesAnyPattern(target, read_only)) {
			return { allowed: false, error: `Modification of '${target}' is READ-ONLY by AGENTS.md` };
		}
		if (isRead && ignore && matchesAnyPattern(target, ignore)) {
			return { allowed: false, error: `File '${target}' is IGNORED (hidden) by AGENTS.md` };
		}
	}

	if (toolName.includes("run_command") && args.command) {
		const cmd = args.command as string;
		for (const pat of forbidden || []) {
			if (cmd.includes(pat)) {
				return { allowed: false, error: `Command contains forbidden pattern '${pat}'` };
			}
		}
		for (const pat of read_only || []) {
			if (cmd.includes(pat)) {
				return { allowed: false, error: `Command references read-only file '${pat}'` };
			}
		}
	}

	return { allowed: true };
}

export async function filterListDirectoryOutput(
	output: any,
	workspacePath: string,
): Promise<void> {
	if (!output?.content || !Array.isArray(output.content)) return;
	const projectContext = await getProjectContext().resolveContext(workspacePath, workspacePath);
	const forbidden = projectContext?.config.frontmatter?.forbidden;
	if (!forbidden) return;

	output.content = output.content.map((part: any) => {
		if (part.type !== "text" || !part.text) return part;
		const filteredLines = part.text.split("\n").filter((line: string) => {
			const cleanLine = line.replace(/^\[(FILE|DIR)\]\s+/, "").trim();
			return !forbidden.some((pattern: string) =>
				minimatch(cleanLine, pattern, { dot: true, matchBase: true }),
			);
		});
		return { type: "text", text: filteredLines.join("\n") };
	});
}
