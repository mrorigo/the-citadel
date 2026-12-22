import {
    generateText,
    jsonSchema,
    type LanguageModel,
    type ModelMessage,
    type TextPart,
    type Tool,
    type ToolCallPart,
    type ToolResultPart,
    tool,
} from "ai";
import { minimatch } from "minimatch";
import { z } from "zod";
import { getConfig } from "../config";
import type { AgentRole } from "../config/schema";
import { getMCPService } from "../services/mcp";
import { getProjectContext } from "../services/project-context";
import { getIgnoredPatterns } from "./gitignore";
import { getInstructionService } from "./instruction";
import { getAgentModel } from "./llm";
import { logger } from "./logger";
import { getPearls, type PearlsClient } from "./pearls";
import { getToolResultMemory } from "./memory";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RuntimeUpdateEvent } from "../runtimes/types";

function smartTruncate(obj: any, limit: number = 500): any {
    if (typeof obj === "string") {
        return obj.length > limit ? `${obj.substring(0, limit)}... (truncated)` : obj;
    }
    if (Array.isArray(obj)) {
        return obj.map((item) => smartTruncate(item, limit));
    }
    if (obj !== null && typeof obj === "object") {
        const result: any = {};
        for (const key in obj) {
            result[key] = smartTruncate(obj[key], limit);
        }
        return result;
    }
    return obj;
}

export interface AgentContext {
    pearlId?: string;
    workspacePath?: string;
    onUpdate?: (event: RuntimeUpdateEvent) => void;
    abortSignal?: AbortSignal;
    resumeSessionId?: string;
    [key: string]: unknown;
}

export class AgentStepLimitReachedError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "AgentStepLimitReachedError";
    }
}

export interface ToolContext extends AgentContext {
    toolCallId: string;
    messages: ModelMessage[];
    pearlsClient?: PearlsClient;
}

export abstract class CoreAgent {
    protected role: AgentRole;
    protected model: LanguageModel;
    protected tools: Record<string, Tool> = {};
    protected dynamicTools: Record<string, Tool> = {};
    protected schemas: Record<string, z.ZodTypeAny> = {};
    protected requiresExplicitCompletion = false;
    protected pearlsClient?: PearlsClient;

    constructor(role: AgentRole, model?: LanguageModel, pearlsClient?: PearlsClient) {
        this.role = role;
        this.model = model || getAgentModel(role);
        this.pearlsClient = pearlsClient;
    }

    /**
     * Override this to provide tools dynamically based on context.
     * These will be merged with registered static tools (like MCP tools).
     */
    protected async getDynamicTools(
        _context?: AgentContext,
    ): Promise<Record<string, Tool>> {
        return {};
    }

    private mcpLoaded = false;
    protected async executeGenerateText(
        messages: ModelMessage[],
        abortSignal?: AbortSignal,
    ): Promise<Awaited<ReturnType<typeof generateText>>> {
        // SANITIZATION: We must remove the 'execute' property before passing tools to the AI SDK.
        // If 'execute' is present, the SDK will auto-call the tool immediately on the provider's response.
        // We handle tool execution manually in our loop to manage logging, approval, and state.
        const sanitizedTools: Record<string, Tool> = {};
        const allTools = { ...this.tools, ...this.dynamicTools };

        for (const [name, tool] of Object.entries(allTools)) {
            const { execute, ...rest } = tool as any;
            sanitizedTools[name] = rest as Tool;
        }

        return generateText({
            model: this.model,
            tools: sanitizedTools,
            messages: messages,
            ...(abortSignal ? { abortSignal } : {}),
        });
    }

    protected async registerBuiltinTools() {
        if (this.mcpLoaded) return;

        const config = getConfig();
        const roleConfig = config.agents[this.role];
        const assignedTools = roleConfig?.mcpTools;

        if (assignedTools && assignedTools.length > 0) {
            const mcp = getMCPService();
            const tools = await mcp.getToolsForAgent(assignedTools);

            for (const tool of tools) {
                const toolName = `${tool.serverName}_${tool.name}`;
                logger.debug(`[${this.role}] Registering MCP tool: ${toolName}`);

                this.registerTool(
                    toolName,
                    tool.description || `MCP Tool from ${tool.serverName}`,
                    // biome-ignore lint/suspicious/noExplicitAny: AI SDK tool registration bridge
                    jsonSchema(tool.inputSchema) as any,
                    // biome-ignore lint/suspicious/noExplicitAny: arguments are generic for MCP
                    async (args: any, toolContext: any) => {
                        const result = await mcp.callTool(tool.serverName, tool.name, args);
                        return result;
                    },
                );
            }
        }
        this.mcpLoaded = true;
    }

    protected registerTool<T extends z.ZodTypeAny, R>(
        name: string,
        description: string,
        schema: T,
        execute: (args: z.infer<T>, toolContext?: ToolContext) => Promise<R>,
    ) {
        const options = {
            description,
            inputSchema: schema,
            execute,
        };
        // We use unknown cast as a way to bridge the gap between our generic T and the SDK internal expectations
        this.tools[name] = tool(
            options as unknown as Parameters<typeof tool>[0],
        ) as Tool;
        this.schemas[name] = schema;
    }

    /**
     * Registers an AI SDK Tool directly, ensuring its schema is discoverable.
     */
    protected registerSdkTool(name: string, sdkTool: Tool) {
        this.tools[name] = sdkTool;
        // In AI SDK v6, the schema is stored in inputSchema
        // biome-ignore lint/suspicious/noExplicitAny: SDK property access
        this.schemas[name] = (sdkTool as any).inputSchema;
    }

    /**
     * Override this to provide the system prompt.
     */
    protected getSystemPrompt(defaultPrompt: string): string {
        return defaultPrompt;
    }

    /**
     * Check permissions based on AGENTS.md frontmatter.
     * NOTE: It could be useful to return the actual path that was blocked, this
     *       would give agent more context to fix the issue.
     */
    protected async checkPermissions(
        toolName: string,
        args: Record<string, unknown>,
        workspacePath?: string,
    ): Promise<{ allowed: boolean; error?: string }> {
        // 1. Identify target paths
        const targets: string[] = [];
        if (!args || typeof args !== 'object') return { allowed: true };

        if ('paths' in args && Array.isArray(args.paths)) {
            targets.push(...(args.paths as string[]));
        }
        if (args.path && typeof args.path === "string") targets.push(args.path);
        if (args.source && typeof args.source === "string")
            targets.push(args.source);
        if (args.destination && typeof args.destination === "string")
            targets.push(args.destination);

        if (targets.length === 0 && !toolName.includes("run_command"))
            return { allowed: true };

        const cwd = workspacePath || process.cwd();
        const projectContext = await getProjectContext().resolveContext(cwd, cwd);

        // Backward compatibility: Fallback to sensible defaults if frontmatter is missing
        const fm = projectContext?.config.frontmatter || {
            ignore: [".git/**", "node_modules/**", ".env", ".DS_Store"],
            forbidden: [".git/**", "node_modules/**"],
            read_only: []
        };

        const { ignore, read_only, forbidden } = fm;

        // Helper to check globs
        const matches = (path: string, patterns: string[]) => {
            for (const pattern of patterns) {
                if (minimatch(path, pattern, { dot: true })) return true; // Standard glob match
                if (path.includes(pattern)) return true; // Simple substring match for safety
            }
            return false;
        };

        // Check Targets
        const autonomyProtected = getConfig().autonomy?.requireHumanApprovalOn || [];
        const isWrite =
            toolName.includes("write") ||
            toolName.includes("edit") ||
            toolName.includes("delete");

        for (const target of targets) {
            // Protected autonomy paths require explicit human approval via ask_decision
            if (isWrite && autonomyProtected.length > 0 && matches(target, autonomyProtected)) {
                return {
                    allowed: false,
                    error: `Modification of protected path '${target}' requires human approval. Call ask_decision before modifying this file.`,
                };
            }

            // Forbidden
            if (forbidden && matches(target, forbidden)) {
                return {
                    allowed: false,
                    error: `Access to '${target}' is FORBIDDEN by AGENTS.md`,
                };
            }

            // Read Only (Write Protection)
            if (read_only && matches(target, read_only)) {
                if (isWrite) {
                    return {
                        allowed: false,
                        error: `Modification of '${target}' is READ-ONLY by AGENTS.md`,
                    };
                }
            }

            // Ignore (Visibility Protection)
            if (ignore && matches(target, ignore)) {
                const isRead =
                    toolName.includes("read") ||
                    toolName.includes("list") ||
                    toolName.includes("search");
                if (isRead) {
                    // We could return allowed: false, OR we could silently filter.
                    // The spec says "Treated as non-existent".
                    // For a direct read, that means "Not Found" error is appropriate (or just blocked).
                    return {
                        allowed: false,
                        error: `File '${target}' is IGNORED (hidden) by AGENTS.md`,
                    };
                }
            }
        }

        // Check Command Strings (Heuristic)
        if (toolName.includes("run_command") && args.command) {
            const cmd = args.command as string;
            if (forbidden) {
                for (const pat of forbidden) {
                    if (cmd.includes(pat))
                        return {
                            allowed: false,
                            error: `Command contains forbidden pattern '${pat}'`,
                        };
                }
            }
            if (read_only) {
                // For read-only, we must assume commands are writes unless we know otherwise?
                // Or just block if they touch read-only files?
                // Let's be conservative: if a command explicitly references a read-only file, block it to be safe.
                for (const pat of read_only) {
                    if (cmd.includes(pat))
                        return {
                            allowed: false,
                            error: `Command references read-only file '${pat}'`,
                        };
                }
            }
        }

        return { allowed: true };
    }

    /**
     * The Unified Loop:
     * - Loads Project Context (AGENTS.md)
     * - Runs a manual loop interacting with the LLM
     * - Handles tool execution manually for better control/logging
     */
    private pruneHistory(messages: ModelMessage[], maxHistoryMessages: number): void {
        if (messages.length <= maxHistoryMessages) return;
        const systemMessage = messages[0];
        const userRequest = messages[1];
        const lastNCount = Math.max(0, maxHistoryMessages - 2);
        const lastN = messages.slice(-lastNCount);

        if (lastN.length > 0 && lastN[0] && lastN[0].role === "tool") {
            const originalIndex = messages.indexOf(lastN[0]);
            if (originalIndex > 0) {
                const preceding = messages[originalIndex - 1];
                if (preceding && preceding !== userRequest && preceding !== systemMessage) {
                    lastN.unshift(preceding);
                }
            }
        }

        messages.length = 0;
        if (systemMessage) messages.push(systemMessage);
        if (userRequest && userRequest !== systemMessage) messages.push(userRequest);
        messages.push(...lastN);
    }

    private writeLlmErrorTrace(
        error: any,
        messages: ModelMessage[],
        workspacePath: string,
        pearlId?: string,
    ): Error {
        const traceId = `trace_${Date.now()}_${pearlId || "unknown"}`;
        const traceDir = join(workspacePath, ".citadel", "traces");
        const tracePath = join(traceDir, `${traceId}.json`);

        let detailedMessage = error.message;
        if (error.responseBody) {
            try {
                const body = JSON.parse(error.responseBody);
                const bodyError = body.error || body;
                const msg = bodyError.message || bodyError.error?.message;
                if (msg && msg !== "Provider returned error") {
                    detailedMessage = `${error.message} (${msg})`;
                }
            } catch {
                // Ignore parse errors
            }
        }

        const traceContent = {
            timestamp: new Date().toISOString(),
            role: this.role,
            pearlId,
            error: {
                name: error.name,
                message: error.message,
                stack: error.stack,
                statusCode: error.statusCode,
                responseBody: error.responseBody,
                data: error.data,
                cause: error.cause,
            },
            messages: messages.map((m) => ({
                role: m.role,
                content: smartTruncate(m.content, 5000),
            })),
            tools: Object.keys(this.tools).map((t) => {
                const toolObj = this.tools[t] as any;
                return {
                    name: t,
                    description: toolObj.description,
                    inputSchema: toolObj.inputSchema,
                    parameters: toolObj.parameters,
                };
            }),
        };

        try {
            mkdirSync(traceDir, { recursive: true });
            writeFileSync(tracePath, JSON.stringify(traceContent, null, 2));
            logger.error(
                `[${this.role}] LLM execution failed (Status: ${error.statusCode || "N/A"}). Detailed trace written to: ${tracePath}`,
                error,
            );
        } catch (logErr) {
            logger.error(`[${this.role}] Failed to write trace file`, logErr);
        }

        return new Error(
            `LLM Error (${error.name}: ${detailedMessage}${error.statusCode ? ` | Status: ${error.statusCode}` : ""}). Trace: ${tracePath}`,
        );
    }

    private buildCompletionHint(completionRetryCount: number): string {
        let hint = `# MANDATORY COMPLETION PROTOCOL
You provided a response but did not call a completion tool. 
To finalize your work, you MUST call exactly one of: \`submit_work\`, \`approve_work\`, \`reject_work\`, or \`fail_work\`.

**Text-only responses are NOT accepted as task completion.** 
If you are finished, submit your work now. If you are still working, continue with your next tool call.`;

        if (completionRetryCount > 1) {
            const primaryTool = Object.keys(this.tools).find(
                (t) =>
                    t.includes("submit_work") ||
                    t.includes("approve_work") ||
                    t.includes("reject_work"),
            );
            if (primaryTool) {
                hint += `\n\n### Tool Schema Reference: ${primaryTool}
\`\`\`json
${JSON.stringify(this.schemas[primaryTool], null, 2)}
\`\`\``;
            }
        }
        return hint;
    }

    private resolveToolItem(rawName: string): { toolName: string; toolItem: any } {
        let toolName = rawName;
        let toolItem = this.tools[toolName];

        if (!toolItem && toolName.length >= 5) {
            const matches = Object.keys(this.tools).filter(
                (k) => k.endsWith(`_${toolName}`) || k.endsWith(`-${toolName}`),
            );
            if (matches.length === 1 && matches[0]) {
                logger.info(`[${this.role}] Auto-resolved tool ${toolName} to ${matches[0]}`);
                toolName = matches[0];
                toolItem = this.tools[toolName] || this.dynamicTools[toolName];
            } else {
                toolItem = this.dynamicTools[toolName] || this.tools[toolName];
            }
        }
        return { toolName, toolItem };
    }

    private async filterListDirectoryOutput(output: any, workspacePath: string): Promise<void> {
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

    private async executeSingleToolCall(
        tc: { toolCallId: string; toolName: string; input: unknown },
        messages: ModelMessage[],
        context: AgentContext | undefined,
        workspacePath: string,
        maxToolResponseSize: number,
        auditLogs: string[],
    ): Promise<{ toolResult: ToolResultPart; finished: boolean }> {
        logger.info(`[${this.role}] Executing tool: ${tc.toolName}`, {
            tool: tc.toolName,
            full_tc: tc,
        });
        context?.onUpdate?.({
            kind: "tool_call",
            toolName: tc.toolName,
            toolCallId: tc.toolCallId,
            status: "running",
            content: JSON.stringify(tc.input ?? {}).slice(0, 300),
        });

        const { toolName, toolItem } = this.resolveToolItem(tc.toolName);
        const makeError = (value: string) => ({
            finished: false,
            toolResult: {
                type: "tool-result",
                toolCallId: tc.toolCallId,
                toolName: tc.toolName,
                output: { type: "error-text", value },
            } as ToolResultPart,
        });

        if (!toolItem) {
            const hint = toolName.includes("read_file")
                ? "Did you mean `filesystem_read_text_file`?"
                : toolName.includes("write_file")
                    ? "Did you mean `filesystem_write_text_file`?"
                    : "";
            return makeError(`Tool ${tc.toolName} not found. ${hint}`);
        }
        if (!toolItem.execute) {
            return makeError(`Tool ${tc.toolName} has no execute method`);
        }

        try {
            const schema = this.schemas[toolName];
            const validatedInput =
                schema && "parse" in schema && typeof schema.parse === "function"
                    ? schema.parse(tc.input)
                    : tc.input;
            const perm = await this.checkPermissions(
                toolName,
                validatedInput as Record<string, unknown>,
                workspacePath,
            );
            if (!perm.allowed) {
                logger.warn(`[${this.role}] Permission denied for ${toolName}: ${perm.error}`);
                return makeError(`Permission Denied: ${perm.error}`);
            }

            if (
                toolName.includes("search_files") ||
                toolName.includes("directory_tree") ||
                toolName.includes("list_directory")
            ) {
                const projectContext = await getProjectContext().resolveContext(
                    workspacePath,
                    workspacePath,
                );
                const ignored = getIgnoredPatterns();
                const frontmatterExcludes = projectContext?.config.frontmatter
                    ? [
                          ...(projectContext.config.frontmatter.forbidden || []),
                          ...(projectContext.config.frontmatter.ignore || []),
                      ]
                    : [".git/**", "node_modules/**", ".env", ".DS_Store"];
                const excludes = Array.from(new Set([...ignored, ...frontmatterExcludes]));
                if (excludes.length > 0) {
                    (validatedInput as any).excludePatterns = excludes;
                }
            }

            const output = await toolItem.execute(validatedInput, {
                toolCallId: tc.toolCallId,
                messages,
                ...(context || {}),
                pearlsClient: this.pearlsClient,
            });

            if (toolName.includes("list_directory")) {
                await this.filterListDirectoryOutput(output, workspacePath);
            }

            const completionTools = [
                "submit_work",
                "approve_work",
                "reject_work",
                "fail_work",
                "enqueue_task",
                "ask_decision",
            ];
            const finished = completionTools.includes(toolName);

            if (output && typeof output === "object" && typeof (output as any).audit === "string") {
                auditLogs.push((output as any).audit);
            }

            let toolOutputValue = typeof output === "string" ? output : JSON.stringify(output);
            const offloadThreshold =
                getConfig().context?.offloadThresholds?.[toolName] || maxToolResponseSize;

            if (toolOutputValue.length > offloadThreshold) {
                logger.info(
                    `[${this.role}] Tool ${toolName} output (${toolOutputValue.length} chars) exceeds threshold (${offloadThreshold}). Offloading to memory.`,
                );
                const memoryId = await getToolResultMemory().store(
                    context?.pearlId || "default",
                    toolOutputValue,
                );
                toolOutputValue = `--- TOOL RESULT OFFLOADED ---\nThe result from '${toolName}' was too large and has been offloaded to Citadel Memory.\nResult ID: ${memoryId}\n\nYou MUST use the 'inspect_result' tool with this ID to query or analyze the content.`;
            } else if (toolOutputValue.length > maxToolResponseSize) {
                const truncated = toolOutputValue.substring(0, maxToolResponseSize);
                toolOutputValue = `${truncated}\n... [Output truncated. Total size: ${toolOutputValue.length} characters (Limit: ${maxToolResponseSize})]`;
                logger.warn(
                    `[${this.role}] Tool ${toolName} output truncated from ${toolOutputValue.length} to ${maxToolResponseSize}`,
                );
            }

            logger.info(`[${this.role}] Tool ${toolName} finished`, {
                tool: toolName,
                input: tc.input,
                output: smartTruncate(output, 500),
                size: toolOutputValue.length,
            });

            context?.onUpdate?.({
                kind: "tool_result",
                toolName,
                toolCallId: tc.toolCallId,
                status: "completed",
                content: toolOutputValue.slice(0, 500),
            });

            return {
                finished,
                toolResult: {
                    type: "tool-result",
                    toolCallId: tc.toolCallId,
                    toolName: tc.toolName,
                    output: { type: "text" as const, value: toolOutputValue },
                } as ToolResultPart,
            };
        } catch (error: unknown) {
            let errorMessage = error instanceof Error ? error.message : String(error);
            if (error instanceof z.ZodError) {
                const formattedIssues = error.issues
                    .map((i) => `${i.path.join(".")}: ${i.message}`)
                    .join("; ");
                errorMessage = `Validation Error: Invalid arguments. Issues: [${formattedIssues}]. Please correct your input and retry.`;
            }
            logger.error(`[${this.role}] Tool execution failed: ${tc.toolName}`, {
                error: errorMessage,
            });
            return makeError(errorMessage);
        }
    }

    async run(prompt: string, context?: AgentContext): Promise<string> {
        logger.info(`[${this.role}] Running...`, {
            role: this.role,
            prompt: prompt.length > 400 ? `${prompt.slice(0, 400)}...` : prompt,
        });

        await this.registerBuiltinTools();
        this.dynamicTools = await this.getDynamicTools(context);

        const workspacePath = context?.workspacePath || process.cwd();
        const baseSystem = await getInstructionService().buildPrompt(
            {
                role: this.role,
                pearlId: context?.pearlId,
                labels: context?.labels as string[] | undefined,
                workspacePath,
                context,
            },
            `You are a ${this.role}. Execute the request.
        
        # Tools
        You have access to tools. You MUST use them to perform actions.
        `,
        );

        const system = this.getSystemPrompt(baseSystem);
        const sessionDir = join(workspacePath, ".citadel", "sessions");
        const sessionId = context?.resumeSessionId || context?.pearlId;
        const sessionFile = sessionId ? join(sessionDir, `${sessionId}.json`) : null;

        let messages: ModelMessage[] = [];
        if (context?.resumeSessionId && sessionFile && existsSync(sessionFile)) {
            try {
                const saved = JSON.parse(readFileSync(sessionFile, "utf-8")) as ModelMessage[];
                if (Array.isArray(saved) && saved.length > 0) {
                    messages = [
                        { role: "system", content: system },
                        ...saved.filter((m) => m.role !== "system"),
                        { role: "user", content: `Follow-up / Resumed Request:\n${prompt}` },
                    ];
                }
            } catch {
                // fall back to fresh conversation
            }
        }
        if (messages.length === 0) {
            const safeContext = { ...(context || {}) };
            delete safeContext.onUpdate;
            delete safeContext.abortSignal;
            messages = [
                { role: "system", content: system },
                {
                    role: "user",
                    content: `Context: ${JSON.stringify(safeContext)}\n\nRequest: ${prompt}`,
                },
            ];
        }

        let finalResult = "";
        let completionRetryCount = 0;
        const maxCompletionRetries = 1;
        let completionToolCalled = false;
        const totalUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
        const auditLogs: string[] = [];
        let finished = false;

        for (let i = 0; i < 50; i++) {
            const config = getConfig();
            const {
                maxHistoryMessages = 20,
                maxToolResponseSize = 50000,
                maxMessageSize = 100000,
            } = config.context || {};

            this.pruneHistory(messages, maxHistoryMessages);

            let result: Awaited<ReturnType<typeof generateText>>;
            try {
                result = await this.executeGenerateText(messages, context?.abortSignal);
            } catch (error: any) {
                throw this.writeLlmErrorTrace(error, messages, workspacePath, context?.pearlId);
            }

            if (result.usage) {
                totalUsage.inputTokens += result.usage.inputTokens || 0;
                totalUsage.outputTokens += result.usage.outputTokens || 0;
                totalUsage.totalTokens += result.usage.totalTokens || 0;
            }

            const assistantContent: (TextPart | ToolCallPart)[] = [];
            if (result.text) assistantContent.push({ type: "text", text: result.text });
            if (result.toolCalls && result.toolCalls.length > 0) {
                assistantContent.push(
                    ...result.toolCalls.map((tc) => ({
                        type: "tool-call" as const,
                        toolCallId: tc.toolCallId,
                        toolName: tc.toolName,
                        input: tc.input,
                    })),
                );
            }

            if (assistantContent.length > 0) {
                const contentStr = JSON.stringify(assistantContent);
                if (contentStr.length > maxMessageSize) {
                    logger.warn(
                        `[${this.role}] Message size ${contentStr.length} exceeds limit ${maxMessageSize}.`,
                    );
                }
                messages.push({ role: "assistant", content: assistantContent });
            }

            finalResult = result.text;
            if (result.text) logger.info(`[${this.role}] Output`, { text: result.text });

            const toolCalls = result.toolCalls;
            if (!toolCalls || toolCalls.length === 0) {
                if (this.requiresExplicitCompletion && !completionToolCalled) {
                    completionRetryCount++;
                    if (completionRetryCount <= maxCompletionRetries) {
                        logger.info(
                            `[${this.role}] Agent exited without completion tool. Providing reminder ${completionRetryCount}/${maxCompletionRetries}.`,
                        );
                        messages.push({
                            role: "user",
                            content: this.buildCompletionHint(completionRetryCount),
                        });
                        continue;
                    }
                }
                break;
            }

            completionRetryCount = 0;
            const toolResults: ToolResultPart[] = [];
            for (const tc of toolCalls) {
                const step = await this.executeSingleToolCall(
                    tc,
                    messages,
                    context,
                    workspacePath,
                    maxToolResponseSize,
                    auditLogs,
                );
                toolResults.push(step.toolResult);
                if (step.finished) {
                    finished = true;
                    completionToolCalled = true;
                }
            }

            messages.push({ role: "tool", content: toolResults });

            if (finished) {
                logger.info(`[${this.role}] Task finished explicitly via tool.`);
                break;
            }

            if (i === 49) {
                logger.warn(
                    `[${this.role}] Agent reached maximum step limit (50 steps) for ${context?.pearlId || "unknown"}`,
                );
                throw new AgentStepLimitReachedError(
                    `Agent reached maximum step limit (50 steps) without explicit completion.`,
                );
            }
        }

        // Persist session history so follow-ups and needs_human resumes retain context
        if (sessionFile && messages.length > 1) {
            try {
                mkdirSync(sessionDir, { recursive: true });
                writeFileSync(sessionFile, JSON.stringify(messages, null, 2), "utf-8");
            } catch (err) {
                logger.debug(`[${this.role}] Failed to persist session history: ${err}`);
            }
        }



        // Report Token Usage if linked to a pearl
        // Combine Audit Logs + Token Usage and Post Comment
        if (context?.pearlId) {
            const auditContent: string[] = [];

            if (auditLogs.length > 0) {
                auditContent.push(auditLogs.join("\n\n"));
            }

            if (auditContent.length > 0 || totalUsage.totalTokens > 0) {
                const parts: string[] = [];
                if (auditContent.length > 0) {
                    parts.push(auditContent.join("\n\n"));
                }

                // Append usage stats (collapsed)
                if (totalUsage.totalTokens > 0) {
                    parts.push(
                        `
<details>
<summary>Agent Usage Stats (${this.role})</summary>

- **Input Tokens**: ${totalUsage.inputTokens}
- **Output Tokens**: ${totalUsage.outputTokens}
- **Total Tokens**: ${totalUsage.totalTokens}
</details>`.trim()
                    );
                }

                const finalComment = parts.join("\n\n---\n\n");

                try {
                    const client = this.pearlsClient || getPearls();
                    // Run in background to not block agent loop
                    client.addComment(context.pearlId, finalComment).catch(err => {
                        logger.warn(`[${this.role}] Failed to post audit comment to pearl ${context.pearlId}`, { error: err });
                    });
                } catch (err) {
                    logger.warn(`[${this.role}] Error preparing audit comment`, { error: err });
                }
            }
        }

        return finalResult;
    }
}
