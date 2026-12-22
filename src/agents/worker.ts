import type { LanguageModel } from "ai";
import type { z } from "zod";
import { type AgentContext, CoreAgent } from "../core/agent";
import { getConfig } from "../config";
import { type AgentRole } from "../config/schema";
import { getPearls, type PearlsClient } from "../core/pearls";
import { getFormulaRegistry } from "../core/formula";
import { logger } from "../core/logger";
import { jsonSchemaToZod } from "../core/schema-utils";
import {
    editFileTool,
    grepSearchTool,
    listFilesTool,
    readFileTool,
    writeFileTool,
} from "../tools/fs";
import { runCommandTool } from "../tools/shell";
import {
    createDelegateTaskTool,
    createReportProgressTool,
    createSubmitWorkTool,
} from "../tools/worker";
import { createAskDecisionTool } from "../tools/decision";
import { createInspectResultTool } from "../tools/inspection";

export class WorkerAgent extends CoreAgent {
    constructor(role: AgentRole = "worker", model?: LanguageModel, pearlsClient?: PearlsClient) {
        super(role, model, pearlsClient);
        this.requiresExplicitCompletion = true;

        let isReadOnly = false;
        try {
            isReadOnly = getConfig().agents?.[role]?.readOnly === true;
        } catch {
            // Config may not be loaded in isolated unit tests
        }

        // --- Native Worktree-Scoped Filesystem & Search Tools ---
        this.registerTool(readFileTool.name, readFileTool.description, readFileTool.schema, readFileTool.handler);
        this.registerTool(listFilesTool.name, listFilesTool.description, listFilesTool.schema, listFilesTool.handler);
        this.registerTool(grepSearchTool.name, grepSearchTool.description, grepSearchTool.schema, grepSearchTool.handler);

        if (!isReadOnly) {
            this.registerTool(writeFileTool.name, writeFileTool.description, writeFileTool.schema, writeFileTool.handler);
            this.registerTool(editFileTool.name, editFileTool.description, editFileTool.schema, editFileTool.handler);

            // --- Shell Execution (Static) ---
            this.registerTool(
                runCommandTool.name,
                runCommandTool.description,
                runCommandTool.schema,
                runCommandTool.handler,
            );
        }

        // Register default tools for easy access/discovery
        this.registerSdkTool("submit_work", createSubmitWorkTool({}, undefined, this.pearlsClient));
        this.registerSdkTool("report_progress", createReportProgressTool({}, this.pearlsClient));
        this.registerSdkTool("delegate_task", createDelegateTaskTool({}, this.pearlsClient));
        this.registerSdkTool("inspect_result", createInspectResultTool({}, this.pearlsClient));
        this.registerSdkTool("ask_decision", createAskDecisionTool({}, this.pearlsClient));
    }

    protected override async getDynamicTools(
        context?: AgentContext,
    ): Promise<Record<string, import("ai").Tool>> {
        const ctx = context || {};
        let outputSchema: z.ZodTypeAny | undefined;

        if (ctx.pearlId) {
            try {
                const pearl = await (this.pearlsClient || getPearls()).get(ctx.pearlId);
                const stepIdx = pearl.labels
                    ?.find((l) => l.startsWith("step:"))
                    ?.split(":")[1];
                const formulaName = pearl.labels
                    ?.find((l) => l.startsWith("formula:"))
                    ?.split(":")[1];

                if (stepIdx && formulaName) {
                    const formula = getFormulaRegistry().get(formulaName);
                    const step = formula?.steps.find((s) => s.id === stepIdx);
                    if (step?.output_schema) {
                        outputSchema = jsonSchemaToZod(step.output_schema);
                        logger.debug(
                            `[Worker] Loaded output schema for ${ctx.pearlId} from ${formulaName}:${stepIdx}`,
                        );
                    }
                }
            } catch (err) {
                logger.warn(
                    `[Worker] Failed to resolve schema for ${ctx.pearlId}: ${err}`,
                );
            }
        }

        return {
            submit_work: createSubmitWorkTool(ctx, outputSchema, this.pearlsClient),
            report_progress: createReportProgressTool(ctx, this.pearlsClient),
            delegate_task: createDelegateTaskTool(ctx, this.pearlsClient),
            inspect_result: createInspectResultTool(ctx, this.pearlsClient),
            ask_decision: createAskDecisionTool(ctx, this.pearlsClient),
        };
    }

    override async run(
        prompt: string,
        context?: Record<string, unknown>,
    ): Promise<string> {
        return super.run(prompt, context);
    }

    protected override getSystemPrompt(defaultPrompt: string): string {
        return `${defaultPrompt}

# Guidelines
1. **Tool-First**: Always prefer tools over manual reasoning if a tool exists.
2. **Persistence**: Use \`report_progress\` for long-running tasks.
3. **Completion**: You MUST call \`submit_work\` to finish. Include a concise \`summary\` of changes.
4. **Filesystem**: 
   - Use \`list_files\`, \`grep_search\`, and \`read_file\` to inspect the workspace before editing.
   - Use \`edit_file\` for surgical edits and \`write_file\` for new files.
   - Respect the exclusion patterns (node_modules, .git, etc.) automatically enforced by your tools.`;
    }
}
