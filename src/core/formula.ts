import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import toml from "@iarna/toml";
import { z } from "zod";
import { logger } from "./logger";

// --- Schemas ---

export const FormulaVariableSchema = z.object({
	description: z.string(),
	required: z.boolean().default(false),
	default: z.string().optional(),
});

export const FormulaProofSchema = z.object({
	kind: z.enum(["command", "file", "pr", "manual"]),
	label: z.string(),
	command: z.string().optional(),
	path: z.string().optional(),
	required: z.boolean().default(true),
});

export const FormulaTriageSchema = z.object({
	agent: z.string().default("architect"),
	max_attempts: z.number().int().min(0).max(3).default(1),
});

export const FormulaStepSchema = z.object({
	id: z.string(),
	title: z.string(),
	description: z.string(),
	needs: z.array(z.string()).optional(), // Dependencies (other step IDs)
	// Smart Formula Extensions
	if: z.string().optional(), // Condition regex/eval string
	for: z
		.object({
			items: z.string(), // Variable containing the list
			as: z.string(), // Variable name for iteration
		})
		.optional(),
	on_failure: z.string().optional(), // Step ID to trigger if this step fails
	// Dynamic Data Piping
	output_schema: z.any().optional(), // Zod definition or JSON schema
	context: z.record(z.string(), z.string()).optional(), // Input context with {{ref}} support
	labels: z.array(z.string()).optional(), // Custom labels for the pearl
	agent: z.string().optional(), // Agent role assigned to perform this step
	verifier: z.string().optional(), // Gatekeeper role assigned to verify this step
	triage: z.union([z.string(), z.literal(false)]).optional(), // Triage role on blocker/max-rejections, or false to escalate straight to human
	proofs: z.array(FormulaProofSchema).optional(), // Required proof/acceptance artifacts
});

export const FormulaSchema = z.object({
	formula: z.string(),
	description: z.string(),
	isolation: z.enum(["worktree", "none"]).optional(),
	triage: FormulaTriageSchema.optional(),
	vars: z.record(z.string(), FormulaVariableSchema).optional(),
	prompts: z.record(z.string(), z.string()).optional(), // Add this: { worker: "...", router: "..." }
	mcp_resources: z.record(z.string(), z.array(z.string())).optional(),
	context_files: z.array(z.string()).optional(),
	steps: z.array(FormulaStepSchema),
});

export type Formula = z.infer<typeof FormulaSchema>;
export type FormulaStep = z.infer<typeof FormulaStepSchema>;

// --- Registry ---

export class FormulaRegistry {
	private formulas: Map<string, Formula> = new Map();
	private basePath: string;

	constructor(basePath?: string) {
		this.basePath = basePath || resolve(process.cwd(), ".citadel/formulas");
	}

	/**
	 * Ordered lowest -> highest priority so project overrides user overrides built-in.
	 */
	public getSearchLayers(): Array<{ dir: string; source: "builtin" | "user" | "project" }> {
		const layers: Array<{ dir: string; source: "builtin" | "user" | "project" }> = [];
		const defaultDir = process.env.CITADEL_DEFAULT_FORMULAS_DIR;
		if (defaultDir && existsSync(defaultDir)) {
			layers.push({ dir: resolve(defaultDir), source: "builtin" });
		}
		const userDir = join(homedir(), ".citadel", "formulas");
		if (existsSync(userDir)) {
			layers.push({ dir: resolve(userDir), source: "user" });
		}
		if (existsSync(this.basePath)) {
			layers.push({ dir: resolve(this.basePath), source: "project" });
		}
		return layers;
	}

	async loadAll(): Promise<void> {
		this.formulas.clear();
		for (const layer of this.getSearchLayers()) {
			const files = await readdir(layer.dir);
			for (const file of files) {
				if (file.endsWith(".toml")) {
					await this.loadFormula(join(layer.dir, file));
				}
			}
		}
	}

	private async loadFormula(path: string): Promise<void> {
		try {
			const content = await readFile(path, "utf-8");
			// Sanitize TOML output to remove potential symbols or non-standard objects
			const raw = JSON.parse(JSON.stringify(toml.parse(content)));
			const formula = FormulaSchema.parse(raw);
			this.formulas.set(formula.formula, formula);
			logger.debug(`[FormulaRegistry] Loaded formula: ${formula.formula}`);
		} catch (error) {
			logger.error(
				`[FormulaRegistry] Failed to load formula from ${path}:`,
				error,
			);
		}
	}

	get(name: string): Formula | undefined {
		return this.formulas.get(name);
	}

	list(): Formula[] {
		return Array.from(this.formulas.values());
	}
}

// Singleton
let _registry: FormulaRegistry | null = null;
export function getFormulaRegistry(basePath?: string): FormulaRegistry {
	if (!_registry) {
		_registry = new FormulaRegistry(basePath);
	}
	return _registry;
}

export function setFormulaRegistry(registry: FormulaRegistry) {
	_registry = registry;
}
