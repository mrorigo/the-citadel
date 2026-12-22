import { tool } from "ai";
import { z } from "zod";
import type { AgentContext } from "../core/agent";
import { getPearls, type PearlsClient } from "../core/pearls";
import { logger } from "../core/logger";
import { getQueue } from "../core/queue";
import { getConfig } from "../config";
import { isGatekeeperRole } from "../config/schema";

export const createSubmitWorkTool = (
    _context: AgentContext,
    outputSchema?: z.ZodTypeAny,
    pearls?: PearlsClient,
) => {
    const parameters = z.object({
        summary: z
            .string()
            .optional()
            .describe("Summary of work done (required if not in output)"),
        output: z
            .union([z.string(), outputSchema || z.record(z.string(), z.unknown())])
            .optional()
            .describe("Output data"),
        acceptance_test_result: z.optional(
            z.string().describe("Result of running the acceptance test"),
        ),
    });

    return tool({
        description: "Submit the completed work for verification",
        inputSchema: parameters,
        // biome-ignore lint/suspicious/noExplicitAny: context provided by AI SDK gracefully handles 2 or 3 args
        execute: async (args: z.infer<typeof parameters>, arg2: any, arg3?: any) => {
            const toolContext = arg3 || arg2;
            const overridePearls = arg3 ? arg2 : pearls;
            const activePearls = overridePearls || getPearls();

            let { summary, output, acceptance_test_result: _acceptance_test_result } =
                args;
            const pearlId = toolContext?.pearlId;
            if (!pearlId) throw new Error("No pearlId found in context");

            // Auto-Extraction: Recover summary if nested in output (common agent error)
            if (!summary && typeof output === "object" && output !== null) {
                const outObj = output as Record<string, unknown>;
                if (typeof outObj.summary === "string") {
                    summary = outObj.summary;
                    logger.info(
                        `[Worker] Auto-extracted summary from output.summary for ${pearlId}`,
                    );
                } else if (typeof outObj.analysis === "string") {
                    // Common pattern in planning steps
                    summary = outObj.analysis;
                    logger.info(
                        `[Worker] Auto-extracted summary from output.analysis for ${pearlId}`,
                    );
                } else if (Object.keys(outObj).length > 0) {
                    const keys = Object.keys(outObj).slice(0, 3).join(", ");
                    summary = `Completed work with structured output (keys: ${keys}...)`;
                    logger.warn(
                        `[Worker] No summary found. Generated fallback summary for ${pearlId}`,
                    );
                }
            }

            if (!summary) {
                if (typeof output === "string" && output.length > 0) {
                    summary =
                        output.length > 100 ? `${output.substring(0, 97)}...` : output;
                } else {
                    throw new Error(
                        "Missing required field: 'summary'. Please provide a brief summary of the work completed, or ensure 'output' contains meaningful data.",
                    );
                }
            }

            // Validate ticket exists FIRST (before any state changes)
            const ticket = getQueue().getActiveTicket(pearlId);
            if (!ticket) {
                try {
                    const pearl = await activePearls.get(pearlId);
                    if (pearl.status === "verify" || pearl.status === "done") {
                        logger.info(
                            `[Worker] Idempotency: Work for ${pearlId} already submitted. Returning success.`,
                        );
                        return {
                            success: true,
                            status: pearl.status,
                            message: "Work already submitted successfully.",
                            summary,
                        };
                    }
                    const savedOutput = getQueue().getOutput(pearlId);
                    if (savedOutput) {
                        logger.warn(
                            `[Worker] Recovery: Pearl ${pearlId} stuck in '${pearl.status}' despite completed ticket. Forcing transition to 'verify'.`,
                        );
                        await activePearls.update(pearlId, { status: "verify" });
                        const recoveredSummary =
                            (savedOutput as Record<string, unknown>)?.summary ||
                            "Recovered summary";
                        return {
                            success: true,
                            status: "verify",
                            summary: recoveredSummary,
                            message: "Work submission recovered and verified.",
                        };
                    }
                } catch (err) {
                    logger.debug(`[Worker] Idempotency check failed: ${err}`);
                }
                throw new Error(
                    `No active ticket found for ${pearlId}. Cannot submit work.`,
                );
            }

            getQueue().complete(ticket.id, output || { summary });
            logger.info(`[Worker] Submitted work for ${pearlId}`, {
                pearlId,
                hasOutput: !!output,
            });

            await activePearls.update(pearlId, {
                status: "verify",
                output: output || { summary },
            });

            const audit = `**Work Submitted**\n\n${summary}\n\n\`\`\`json\n${JSON.stringify(output || {}, null, 2)}\n\`\`\``;

            return {
                success: true,
                status: "verify",
                summary,
                message: "Work submitted successfully.",
                audit,
            };
        },
    });
};

// NOTE: This tool should perhaps add history to the pearl?
export const createReportProgressTool = (_context: AgentContext, pearls?: PearlsClient) => {
    const parameters = z
        .object({
            message: z.string().optional().describe("Progress message"),
            reasoning: z
                .string()
                .optional()
                .describe("Reasoning or detailed progress"),
        })
        .passthrough();

    return tool({
        description: "Report progress on the current task without submitting it",
        inputSchema: parameters,
        // biome-ignore lint/suspicious/noExplicitAny: context provided by AI SDK gracefully handles 2 or 3 args
        execute: async (args: z.infer<typeof parameters>, arg2: any, arg3?: any) => {
            const toolContext = arg3 || arg2;
            const overridePearls = arg3 ? arg2 : pearls;
            const activePearls = overridePearls || getPearls();
            const pearlId = toolContext?.pearlId;
            if (!pearlId)
                return {
                    success: false,
                    message: "No pearlId found in context",
                };

            const msg = args.message || args.reasoning || "Working on it...";
            logger.info(`[Worker] Progress on ${pearlId}: ${msg}`);
            await activePearls.update(pearlId, { status: "in_progress" });
            await activePearls.addComment(pearlId, msg);

            return { success: true, message: msg };
        },
    });
};


export const createDelegateTaskTool = (_context: AgentContext, pearls?: PearlsClient) => {
    let roles: string[] = ["worker"];
    try {
        const config = getConfig();
        if (config.agents) {
            roles = Object.keys(config.agents).filter(
                (r) => !isGatekeeperRole(r, config.agents[r]),
            );
        }
    } catch {
        // Fallback if config not loaded
    }

    const parameters = z.object({
        parentPearlId: z
            .string()
            .optional()
            .describe("The ID of the parent pearl (optional if in context)"),
        title: z.string().describe("Title of the subtask"),
        priority: z.enum(["low", "normal", "high", "critical"]).default("normal"),
        tags: z.array(z.string()).optional(),
        description: z
            .string()
            .optional()
            .describe("Detailed description of the subtask"),
        role: z
            .enum(roles as [string, ...string[]])
            .optional()
            .describe(
                `The specialized role required for this task. Available: ${roles.join(", ")}`,
            ),
    });

    return tool({
        description: "Delegate a subtask to another worker (creating a child pearl)",
        inputSchema: parameters,
        // biome-ignore lint/suspicious/noExplicitAny: context provided by AI SDK gracefully handles 2 or 3 args
        execute: async (args: z.infer<typeof parameters>, arg2: any, arg3?: any) => {
            const toolContext = arg3 || arg2;
            const overridePearls = arg3 ? arg2 : pearls;
            const activePearls = overridePearls || getPearls();

            const {
                title,
                priority,
                tags,
                description,
                parentPearlId: argParentPearlId,
            } = args;
            const parentPearlId = argParentPearlId || toolContext?.pearlId;

            if (!parentPearlId) {
                return {
                    success: false,
                    error:
                        "Cannot delegate: No active parent pearl (missing context and argument)",
                };
            }

            try {
                // Fix: Call create(title, options) correctly
                const pearl = await activePearls.create(title, {
                    description: description,
                    labels: [...(tags || []), "delegated"],
                    priority:
                        priority === "critical"
                            ? 0
                            : priority === "high"
                                ? 1
                                : priority === "normal"
                                    ? 2
                                    : 3,
                    parent: parentPearlId, // Note: 'parent', not 'parent_id' based on options interface
                    assignee: args.role,
                });

                const metadata: Record<string, unknown> = {};
                if (args.role) {
                    metadata.role = args.role;
                    await activePearls.runCommand([
                        "meta",
                        "set",
                        pearl.id,
                        "role",
                        args.role,
                        "--format",
                        "json",
                    ]);
                }

                try {
                    // Establish parent-child dependency (parent depends on child)
                    await activePearls.addDependency(parentPearlId, pearl.id);

                    // Enqueue the child task
                    getQueue().enqueue(pearl.id, 2, "worker");

                    logger.info(
                        `[Worker] Delegated subtask ${pearl.id} (role: ${args.role || "worker"}) from ${parentPearlId}`,
                    );

                    return {
                        success: true,
                        pearlId: pearl.id,
                        message: `Delegated subtask '${title}' (ID: ${pearl.id}, Role: ${args.role || "worker"})`,
                    };
                } catch (linkErr) {
                    logger.error(
                        `[Worker] Delegation linking/enqueuing failed for ${pearl.id}. Attempting rollback.`,
                        linkErr,
                    );
                    // Rollback: try to cancel/delete the orphan pearl
                    try {
                        await activePearls.runCommand(["delete", pearl.id, "--yes"]);
                    } catch (delErr) {
                        logger.error(`[Worker] Failed to rollback orphan pearl ${pearl.id}`, delErr);
                    }
                    throw linkErr;
                }
            } catch (err: unknown) {
                const error = err as Error;
                return {
                    success: false,
                    error: `Failed to delegate: ${error.message}`,
                };
            }
        },
    });
};
