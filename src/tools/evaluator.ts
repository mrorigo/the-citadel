import { tool } from "ai";
import { z } from "zod";
import { getConfig } from "../config";
import type { AgentContext } from "../core/agent";
import { getPearls, type PearlsClient } from "../core/pearls";

export const createApproveWorkTool = (_context: AgentContext, pearls?: PearlsClient) => {
    const parameters = z.object({
        acceptance_test: z
            .union([z.string(), z.array(z.string())])
            .describe("The acceptance criteria/test that passed"),
        feedback: z.string().optional().describe("Optional feedback or comments"),
    });

    return tool({
        description: "Approve the submitted work, marking the task as Done",
        inputSchema: parameters,
        // biome-ignore lint/suspicious/noExplicitAny: context provided by AI SDK gracefully handles 2 or 3 args
        execute: async (args: z.infer<typeof parameters>, arg2: any, arg3?: any) => {
            const toolContext = arg3 || arg2;
            const overridePearls = arg3 ? arg2 : pearls;
            const activePearls = overridePearls || getPearls();

            const { acceptance_test, feedback } = args;
            const pearlId = toolContext?.pearlId;
            if (!pearlId)
                throw new Error("No pearlId found in context");

            const testStr = Array.isArray(acceptance_test)
                ? acceptance_test.join("\n")
                : acceptance_test;
            const finalTest = feedback
                ? `${testStr}\nFeedback: ${feedback}`
                : testStr;
            await activePearls.update(pearlId, {
                status: "done",
                acceptance_test: finalTest,
            });
            const audit = `**Work Approved**\n\n${feedback || "No feedback provided."}`;
            return {
                success: true,
                message: `Approved work for ${pearlId}`,
                audit,
            };
        },
    });
};

export const createRejectWorkTool = (_context: AgentContext, pearls?: import("../core/pearls").PearlsClient) => {
    const parameters = z.object({
        reason: z.string().describe("Reason for rejection"),
        feedback: z
            .string()
            .describe("Constructive feedback to help the worker fix the issue"),
    });

    return tool({
        description: "Reject the work and send it back to the Worker",
        inputSchema: parameters,
        // biome-ignore lint/suspicious/noExplicitAny: context provided by AI SDK gracefully handles 2 or 3 args
        execute: async (args: z.infer<typeof parameters>, arg2: any, arg3?: any) => {
            const toolContext = arg3 || arg2;
            const overridePearls = arg3 ? arg2 : pearls;
            const activePearls = overridePearls || getPearls();

            const { reason: _reason, feedback: _feedback } = args;
            const pearlId = toolContext?.pearlId;
            if (!pearlId)
                throw new Error("No pearlId found in context");

            const pearl = await activePearls.get(pearlId);
            const labels = new Set((pearl.labels || []).filter((l: string) => l !== "verify"));
            labels.add("rejected");

            const prevRejections = Number(pearl.context?.rejection_count || 0);
            const nextRejections = prevRejections + 1;
            let maxRejections = 2;
            try {
                maxRejections = getConfig().autonomy?.maxRejections ?? 2;
            } catch {
                // config may not be loaded in isolated unit tests
            }

            if (nextRejections > maxRejections) {
                labels.add("hitl:decision");
                const decision = {
                    id: `dec-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
                    question: `Gatekeeper rejected this task ${nextRejections} times. How should we proceed?`,
                    options: [
                        {
                            id: "send_back",
                            label: "Send back to worker with my guidance",
                            rationale: `Latest rejection: ${args.reason}`,
                            recommended: true,
                        },
                        {
                            id: "override_approve",
                            label: "Approve as-is and override Gatekeeper",
                        },
                        {
                            id: "fail_close",
                            label: "Fail and close this task",
                        },
                    ],
                    allow_free_text: true,
                    created_at: new Date().toISOString(),
                    source: "gatekeeper_rejection",
                };
                await activePearls.update(pearlId, {
                    status: "needs_human",
                    labels: Array.from(labels),
                    context: {
                        ...(pearl.context || {}),
                        rejection_count: nextRejections,
                        pending_decision: decision,
                    },
                });
                const audit = `**Escalated to Human (Rejection Loop)**\n\nRejections: ${nextRejections}/${maxRejections}\nReason: ${args.reason}\nFeedback: ${args.feedback}`;
                return {
                    success: true,
                    escalated: true,
                    message: `Rejected ${nextRejections} times — escalated ${pearlId} to needs_human.`,
                    audit,
                };
            }

            await activePearls.update(pearlId, {
                status: "open",
                labels: Array.from(labels),
                context: {
                    ...(pearl.context || {}),
                    rejection_count: nextRejections,
                },
            });

            const audit = `**Work Rejected** (${nextRejections}/${maxRejections})\n\nReason: ${args.reason}\nFeedback: ${args.feedback}`;

            return {
                success: true,
                message: `Rejected work for ${pearlId}. Sent back to worker.`,
                audit,
            };
        },
    });
};

export const createFailWorkTool = (_context: AgentContext, pearls?: import("../core/pearls").PearlsClient) => {
    const parameters = z.object({
        reason: z.string().describe("Reason for failure"),
    });

    return tool({
        description: "Mark the task as completely Failed (irrecoverable)",
        inputSchema: parameters,
        // biome-ignore lint/suspicious/noExplicitAny: context provided by AI SDK gracefully handles 2 or 3 args
        execute: async (args: z.infer<typeof parameters>, arg2: any, arg3?: any) => {
            const toolContext = arg3 || arg2;
            const overridePearls = arg3 ? arg2 : pearls;
            const activePearls = overridePearls || getPearls();

            const { reason: _reason } = args;
            const pearlId = toolContext?.pearlId;
            if (!pearlId)
                throw new Error("No pearlId found in context");

            const pearl = await activePearls.get(pearlId);
            const labels = new Set((pearl.labels || []).filter((l: string) => l !== "verify"));
            labels.add("failed");

            await activePearls.update(pearlId, {
                status: "done",
                labels: Array.from(labels),
            });

            const audit = `**Work Failed**\n\nReason: ${args.reason}`;

            return {
                success: true,
                message: `Marked ${pearlId} as failed`,
                audit,
            };
        },
    });
};
