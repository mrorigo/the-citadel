import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getConfig } from "../config";
import { isGatekeeperRole } from "../config/schema";

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const BUNDLED_INSTRUCTIONS_DIR = resolve(MODULE_DIR, "../../.citadel/instructions");

/**
 * Resolves an instruction markdown file in layered priority order:
 * 1. Project override:  <workspacePath>/.citadel/instructions/<filename>
 * 2. User-global:       $CITADEL_INSTRUCTIONS_DIR or ~/.citadel/instructions/<filename>
 * 3. Built-in default:  $CITADEL_DEFAULT_INSTRUCTIONS_DIR or bundled .citadel/instructions/<filename>
 */
export function resolveInstructionFile(
	filename: string,
	workspacePath?: string,
	projectRoot?: string,
): string | null {
	const userGlobalDir =
		process.env.CITADEL_INSTRUCTIONS_DIR || join(homedir(), ".citadel", "instructions");
	const defaultDir =
		process.env.CITADEL_DEFAULT_INSTRUCTIONS_DIR || BUNDLED_INSTRUCTIONS_DIR;

	const candidates: string[] = [];
	if (projectRoot) {
		candidates.push(resolve(projectRoot, ".citadel/instructions", filename));
	}
	const root = workspacePath || process.cwd();
	if (root !== projectRoot) {
		candidates.push(resolve(root, ".citadel/instructions", filename));
	}
	candidates.push(
		resolve(userGlobalDir, filename),
		resolve(defaultDir, filename),
	);

	for (const candidate of candidates) {
		if (existsSync(candidate)) {
			return candidate;
		}
	}
	return null;
}
import type { AgentRole } from "../config/schema";
import { getProjectContext } from "../services/project-context";
import { getPearls, type PearlsClient } from "./pearls";
import { BrainIndex } from "./brain";
import { getFormulaRegistry, type FormulaRegistry } from "./formula";
import { logger } from "./logger";
import { MCPResourceProvider } from "./mcp-resource-provider";
import { getGlobalSingleton } from "./registry";
import type { MCPService } from "../services/mcp";

export interface InstructionContext {
	role: AgentRole;
	pearlId?: string;
	labels?: string[];
	workspacePath?: string;
	projectRoot?: string;
	context?: Record<string, unknown>;
}

export interface InstructionProvider {
	name: string;
	priority: number; // Higher priority = appended later
	getInstructions(ctx: InstructionContext): Promise<string | null>;
}

/**
 * Loads project-specific top-level protocol from .citadel/instructions/protocol.md
 * This has the lowest priority value (5), meaning it appears at the very top.
 */
export class CustomProtocolProvider implements InstructionProvider {
	name = "custom-protocol";
	priority = 5;

	async getInstructions(ctx: InstructionContext): Promise<string | null> {
		const path = resolveInstructionFile("protocol.md", ctx.workspacePath, ctx.projectRoot);
		if (path) {
			try {
				const content = await readFile(path, "utf-8");
				return `# ⚠️ PROTOCOL (Highest Priority)\n${content}`;
			} catch (err) {
				logger.error(`[CustomProtocolProvider] Failed to read ${path}:`, err);
			}
		}
		return null;
	}
}

/**
 * Loads AGENTS.md from project root.
 */
export class GlobalProvider implements InstructionProvider {
	name = "global";
	priority = 10;

	async getInstructions(ctx: InstructionContext): Promise<string | null> {
		const parts: string[] = [];
		const root = ctx.workspacePath || process.cwd();

		// 1. Always load project-wide AGENTS.md as the foundation
		const projectContext = await getProjectContext().resolveContext(
			root,
			root,
		);
		if (projectContext) {
			parts.push(`# PROJECT RULES (AGENTS.md)
You must follow these rules from the project configuration:

## Raw Configuration
${projectContext.config.raw}

Always prioritize these project-specific instructions over general knowledge.`);
		}

		// 2. Additionally, load persona/assignee file if one exists (stacks on top of AGENTS.md)
		if (ctx.pearlId) {
			try {
				const pearl = await getPearls().get(ctx.pearlId);
				if (pearl.assignee) {
					const agentPath = resolve(root, `agents/${pearl.assignee}.md`);
					if (existsSync(agentPath)) {
						const content = await readFile(agentPath, "utf-8");
						parts.push(`# AGENT PERSONA: ${pearl.assignee.toUpperCase()}
You are embodying the persona of ${pearl.assignee}. Adopt the following style and voice, while still adhering to the project rules above:

${content}`);
					}
				}
			} catch (err) {
				logger.warn(`[GlobalProvider] Error fetching assignee persona for ${ctx.pearlId}: ${err}`);
			}
		}

		return parts.length > 0 ? parts.join("\n\n---\n\n") : null;
	}
}

/**
 * Hardcoded defaults for Citadel roles.
 * Provides a universal System Integrity block for all roles,
 * and a Worker base protocol for worker-type roles.
 */
export class BuiltinProvider implements InstructionProvider {
	name = "builtin";
	priority = 15;

	async getInstructions(ctx: InstructionContext): Promise<string | null> {
		const parts: string[] = [];

		let roleCfg: { kind?: "worker" | "gatekeeper"; readOnly?: boolean } | undefined;
		try {
			roleCfg = getConfig().agents?.[ctx.role];
		} catch {
			// Config may not be loaded in isolated unit tests
		}

		if (isGatekeeperRole(ctx.role, roleCfg)) {
			parts.push(`## Verification Mode: FAIL-FAST
You are the Gatekeeper (Evaluator). Your purpose is to verify that the work meets the requirements and acceptance tests defined in the task.

### Rejection Priority
If you detect that core requirements or acceptance tests are unfulfilled (e.g., a required file is missing, or a required state persistence was skipped), you MUST NOT loop or wait. Call \`reject_work\` IMMEDIATELY with a detailed explanation of what is missing.

### Integrity Verification
Before approving, you must explicitly search for evidence that the work has been properly persisted according to the task instructions.`);
		} else if (ctx.role !== "router") {
			const persistenceBlock = roleCfg?.readOnly
				? `### Read-Only Mode
- This role is read-only. Do not attempt to modify files or run shell commands; deliver your analysis or plan via \`submit_work\`.`
				: `### Persistence & Git
- Every successful task must result in an atomic Git commit.
- Use descriptive messages: \`feat(role): summary [pearlId]\`.`;

			parts.push(`## Worker Base Protocol

### Codebase Exploration
Before reasoning from scratch, inspect existing patterns, symbols, and tests before making changes.

${persistenceBlock}

### Escalation & Human Decisions
- When blocked by an ambiguous product, design, or security decision, request human input via \`ask_decision\` (or delegate via \`delegate_task\` if sub-work is needed).`);
		}

		return parts.length > 0 ? parts.join("\n\n") : null;
	}
}

/**
 * Loads role-specific instructions using layered resolution:
 * project (.citadel/instructions/) -> user (~/.citadel/instructions/) -> built-in defaults.
 */
export class RoleProvider implements InstructionProvider {
	name = "role";
	priority = 20;

	async getInstructions(ctx: InstructionContext): Promise<string | null> {
		const path = resolveInstructionFile(`role-${ctx.role}.md`, ctx.workspacePath, ctx.projectRoot);
		if (path) {
			try {
				return await readFile(path, "utf-8");
			} catch (err) {
				logger.error(`[RoleProvider] Failed to read ${path}:`, err);
			}
		}
		return null;
	}
}

/**
 * Loads scoped project memory (Concepts & Decisions) from .citadel/brain/
 */
export class BrainProvider implements InstructionProvider {
	name = "brain";
	priority = 25;

	async getInstructions(ctx: InstructionContext): Promise<string | null> {
		const roots = [ctx.projectRoot, ctx.workspacePath, process.cwd()].filter(
			(r): r is string => Boolean(r),
		);
		const root = roots.find((r) => existsSync(resolve(r, ".citadel/brain")));
		if (!root) return null;

		const brain = new BrainIndex(root);
		try {
			const affectedPaths: string[] = [];
			const plan = ctx.context?.plan as { affected_files?: unknown } | undefined;
			if (Array.isArray(plan?.affected_files)) {
				affectedPaths.push(...plan.affected_files.map(String));
			}
			const pearl = ctx.context?.pearl as { title?: string; description?: string } | undefined;
			const query = [pearl?.title, pearl?.description].filter(Boolean).join(" ");
			const tags = (ctx.labels || []).map((l) => (l.includes(":") ? l.split(":")[1] || l : l));

			const resolved = brain.resolveForTicket({
				query,
				affectedPaths,
				tags,
				limit: 5,
			});
			// Always pin foundational project concepts (`invariants` and `architecture`) if present
			// so FTS ranking can never crowd out cross-cutting project invariants.
			const allEntries = brain.listEntries();
			const pinned = ["concepts/invariants", "concepts/architecture"]
				.map((id) => allEntries.find((e) => e.id === id))
				.filter((e): e is NonNullable<typeof e> => Boolean(e));
			const seenIds = new Set(pinned.map((e) => e.id));
			const entries = [...pinned, ...resolved.filter((e) => !seenIds.has(e.id))];
			if (entries.length === 0) return null;

			const formatted = entries
				.map((e) => `### [${e.kind === "decisions" ? "ADR" : "Concept"}] ${e.title}\n${e.body}`)
				.join("\n\n");
			return `# PROJECT BRAIN (Scoped Memory)\n${formatted}`;
		} finally {
			brain.close();
		}
	}
}

/**
 * Loads instructions from Formula if the pearl is part of a formula.
 */
export class FormulaProvider implements InstructionProvider {
	name = "formula";
	priority = 30;
	private pearls: PearlsClient;
	private formulaRegistry: FormulaRegistry;

	constructor(
		pearls?: PearlsClient,
		formulaRegistry?: FormulaRegistry,
	) {
		this.pearls = pearls || getPearls();
		this.formulaRegistry = formulaRegistry || getFormulaRegistry();
	}

	async getInstructions(ctx: InstructionContext): Promise<string | null> {
		if (!ctx.pearlId) return null;

		try {
			const pearl = await this.pearls.get(ctx.pearlId);
			const formulaLabel = pearl.labels?.find((l) => l.startsWith("formula:"));
			if (!formulaLabel) return null;

			const formulaName = formulaLabel.split(":")[1];
			if (!formulaName) return null;
			const formula = this.formulaRegistry.get(formulaName);

			if (formula?.prompts) {
				const prompts = formula.prompts;
				return prompts[ctx.role] || null;
			}
		} catch (err) {
			logger.debug(`[FormulaProvider] Error fetching formula prompts: ${err}`);
		}
		return null;
	}
}

/**
 * Loads instructions based on tags (labels) like tag-git.md using layered resolution:
 * project (.citadel/instructions/) -> user (~/.citadel/instructions/) -> built-in defaults.
 */
export class TagProvider implements InstructionProvider {
	name = "tag";
	priority = 40;

	async getInstructions(ctx: InstructionContext): Promise<string | null> {
		if (!ctx.labels || ctx.labels.length === 0) return null;

		const results: string[] = [];
		for (const label of ctx.labels) {
			const tagName = (label.startsWith("tag:") ? label.split(":")[1] : label) || label;
			const normalizedName = tagName.replace(/:/g, "-");

			const entries = [
				{ filename: `tag-${normalizedName}.md`, label: `## TAG: ${tagName}` },
				{ filename: `tag-${normalizedName}--${ctx.role}.md`, label: `## TAG: ${tagName} (Role: ${ctx.role})` },
			];

			for (const entry of entries) {
				const resolvedPath = resolveInstructionFile(entry.filename, ctx.workspacePath, ctx.projectRoot);
				if (resolvedPath) {
					try {
						const content = await readFile(resolvedPath, "utf-8");
						results.push(`${entry.label}\n${content}`);
					} catch (err) {
						logger.error(`[TagProvider] Failed to read ${resolvedPath}:`, err);
					}
				}
			}
		}

		return results.length > 0 ? results.join("\n\n") : null;
	}
}

/**
 * Loads status of blocking sub-tasks for the current pearl.
 */
export class SubTaskProvider implements InstructionProvider {
	name = "sub-task";
	priority = 45;
	private pearls: PearlsClient;

	constructor(pearls?: PearlsClient) {
		this.pearls = pearls || getPearls();
	}

	async getInstructions(ctx: InstructionContext): Promise<string | null> {
		if (!ctx.pearlId) return null;

		try {
			// Find all sub-tasks (pearls that BLOCK this one)
			const allPearls = await this.pearls.getAll();
			const currentPearl = allPearls.find((p) => p.id === ctx.pearlId);
			if (!currentPearl) return null;

			const blockers = allPearls.filter((p) => 
				currentPearl.blockers?.includes(p.id)
			);

			if (blockers.length === 0) return null;

			const parts = blockers.map((p: any) => {
				const status = p.status.toUpperCase();
				let outputNote = "";
				const outputData = p.output || p.metadata?.output;
				if (outputData) {
					outputNote = `\nOutput: ${typeof outputData === "string" ? outputData : JSON.stringify(outputData)}`;
				}
				return `#### SUBTASK: ${p.title} (ID: ${p.id})
Status: ${status}${outputNote}`;
			});

			return `## SUBTASK STATUS (BLOCKERS)
The following tasks were delegated and must be considered in your reasoning:

${parts.join("\n\n")}`;
		} catch (err) {
			logger.warn(`[SubTaskProvider] Error fetching subtasks for ${ctx.pearlId}: ${err}`);
			return null;
		}
	}
}

/**
 * Loads custom instructions from pearl context.
 */
export class ContextProvider implements InstructionProvider {
	name = "context";
	priority = 50;

	async getInstructions(ctx: InstructionContext): Promise<string | null> {
		if (!ctx.context || Object.keys(ctx.context).length === 0) return null;

		const parts: string[] = [];

		// Surface all context vars as structured data
		const { custom_instructions, ...vars } = ctx.context;

		if (Object.keys(vars).length > 0) {
			const varLines = Object.entries(vars)
				.map(([k, v]) => `- **${k}**: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
				.join('\n');
			parts.push(`## TASK CONTEXT\nThe following context variables were provided for this task:\n${varLines}`);
		}

		if (custom_instructions) {
			parts.push(`## DYNAMIC INSTRUCTIONS\n${custom_instructions}`);
		}

		return parts.length > 0 ? parts.join('\n\n') : null;
	}

}

/**
 * Enforcement of Completion Protocol.
 * This is the HIGHEST priority (priority=100) and appears at the bottom.
 */
export class EnforcementProvider implements InstructionProvider {
	name = "enforcement";
	priority = 100;

	async getInstructions(_ctx: InstructionContext): Promise<string | null> {
		return `# MANDATORY COMPLETION PROTOCOL
You are strictly prohibited from ending your response with text alone. 
To finalize your work, you MUST call exactly one of the completion tools: \`submit_work\`, \`approve_work\`, \`reject_work\`, or \`fail_work\`.

**Failure to call a completion tool will result in the task being discarded as incomplete.** 
Text-only summaries are NOT submissions. You must trigger the framework catalyst tools.`;
	}
}

export class InstructionService {
	private providers: InstructionProvider[] = [];

	constructor(
		pearls?: PearlsClient,
		mcpService?: MCPService,
		formulaRegistry?: FormulaRegistry,
	) {
		this.providers = [
			new CustomProtocolProvider(),
			new GlobalProvider(),
			new BuiltinProvider(),
			new RoleProvider(),
			new BrainProvider(),
			new MCPResourceProvider(mcpService, pearls, formulaRegistry),
			new FormulaProvider(pearls, formulaRegistry),
			new TagProvider(),
			new SubTaskProvider(pearls),
			new ContextProvider(),
			new EnforcementProvider(),
		].sort((a, b) => a.priority - b.priority);
	}

	async buildPrompt(
		ctx: InstructionContext,
		basePrompt: string,
	): Promise<string> {
		const additions: string[] = [];

		logger.debug(`[InstructionService] Building prompt for role ${ctx.role} with base prompt of ${basePrompt.length} chars`);
		for (const provider of this.providers) {
			try {
				const instructions = await provider.getInstructions(ctx);
				if (instructions) {
					logger.debug(`[InstructionService] Provider ${provider.name} added instructions ${instructions.length} chars`);
					additions.push(instructions);
				}
			} catch (err) {
				logger.error(
					`[InstructionService] Provider ${provider.name} failed:`,
					err,
				);
			}
		}

		if (additions.length === 0) return basePrompt;

		const finalPrompt = `
${basePrompt}

# ADDITIONAL INSTRUCTIONS
${additions.join("\n\n---\n\n")}
`;
		logger.debug(`[InstructionService] Final prompt ${finalPrompt.length} chars`);
		return finalPrompt;
	}
}

export function getInstructionService(
	pearls?: PearlsClient,
	mcpService?: MCPService,
	formulaRegistry?: FormulaRegistry,
): InstructionService {
	return getGlobalSingleton(
		"instruction_service",
		() => new InstructionService(pearls, mcpService, formulaRegistry),
	);
}
