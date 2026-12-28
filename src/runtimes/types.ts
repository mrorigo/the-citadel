import type { AgentRole } from "../config/schema";
import type { Pearl } from "../core/pearls";

export type AcpPresetName =
	| "claude-code"
	| "codex"
	| "gemini"
	| "opencode"
	| "ollama-opencode";

export const ACP_PRESETS: Record<AcpPresetName, { command: string; args: string[] }> = {
	"claude-code": { command: "npx", args: ["-y", "@agentclientprotocol/claude-agent-acp"] },
	codex: { command: "npx", args: ["-y", "@agentclientprotocol/codex-acp@latest"] },
	gemini: { command: "gemini", args: ["--acp"] },
	opencode: { command: "opencode", args: ["acp"] },
	"ollama-opencode": { command: "ollama", args: ["launch", "-y", "opencode", "--", "acp"] },
};

export interface RuntimeMcpServerConfig {
	name: string;
	command?: string;
	args?: string[];
	env?: Record<string, string>;
	url?: string;
	headers?: Record<string, string>;
}

export type RuntimeActivityState =
	| "starting"
	| "working"
	| "idle"
	| "waiting_permission"
	| "waiting_decision"
	| "rate_limited"
	| "disconnected"
	| "stale";

export interface RuntimeUsageMetrics {
	usedTokens?: number;
	contextSize?: number;
	inputTokens?: number;
	cachedInputTokens?: number;
	outputTokens?: number;
	costUsd?: number;
	rateLimitResetAt?: number;
}

export interface RuntimeTelemetry {
	pearlId: string;
	state: RuntimeActivityState;
	role?: string;
	runtime?: string;
	model?: string;
	effort?: ReasoningEffort;
	lastTool?: string;
	usage?: RuntimeUsageMetrics;
	updatedAt: number;
}

export interface RuntimeUpdateEvent {
	kind: "text" | "thought" | "tool_call" | "tool_result" | "plan" | "raw";
	content?: string;
	toolName?: string;
	toolCallId?: string;
	status?: string;
	usage?: RuntimeUsageMetrics;
	activityState?: RuntimeActivityState;
	raw?: unknown;
}

export interface RuntimePermissionRequest {
	sessionId: string;
	toolName?: string;
	title?: string;
	paths?: string[];
	command?: string;
	options: Array<{ optionId: string; name: string; kind: string }>;
}

export type ReasoningEffort = "low" | "medium" | "high" | "xhigh";

export interface RuntimeExecutionRequest {
	pearl: Pearl;
	role: AgentRole;
	prompt: string;
	systemInstructions?: string;
	workspacePath: string;
	resumeSessionId?: string;
	model?: string;
	effort?: ReasoningEffort;
	mcpServers?: RuntimeMcpServerConfig[];
	onUpdate?: (event: RuntimeUpdateEvent) => void;
	onPermissionRequest?: (
		req: RuntimePermissionRequest,
	) => Promise<{ decision: "allow" | "deny" | "needs_human"; optionId?: string }>;
}

export interface RuntimeExecutionResult {
	status: "completed" | "needs_human" | "failed";
	sessionId?: string;
	output?: unknown;
	stopReason?: string;
	exitCode?: number;
	error?: string;
}

export interface WorkerRuntime {
	readonly name: string;
	execute(req: RuntimeExecutionRequest, signal?: AbortSignal): Promise<RuntimeExecutionResult>;
}
