export const SUPPORTED_MCP_VERSIONS = ["2026-07-28", "2025-11-25", "2025-06-18"] as const;

export const OPERATOR_INSTRUCTIONS =
	"You are connected to a multi-workspace Citadel orchestration factory. " +
	"Call `get_factory_status` or `list_workspaces` first to see active repositories, running conductors, and pending human decisions. " +
	"Pass `workspace` (ID or name) to any tool to target a specific repository. " +
	"Read `citadel://guide/operator` for the full coordinator playbook.";

export const OPERATOR_GUIDE_MARKDOWN = `# Citadel Multi-Workspace Operator Guide

You are acting as an external coordinator driving one or more Citadel workspaces via MCP.

## 1. Inspect the Factory First
- Call \`get_factory_status\` (or read \`citadel://factory/status\`) for a cross-workspace rollup of running conductors, pending Decision Cards, live telemetry, and connected remote runners.
- Call \`list_workspaces\` to list all registered repositories and see which ones are running.
- Call \`control_workspace\` (\`start\` | \`stop\` | \`select\`) to start or stop a workspace's Conductor without disturbing other running workspaces.

## 2. Target Any Workspace
- Every ticket, goal, formula, and activity tool accepts an optional \`workspace\` argument (workspace ID or name). If omitted, it targets the active workspace.
- Multiple workspaces can execute concurrently; remote runners (\`list_runners\`) are shared across all workspaces.

## 3. Dispatching Work
- **Multi-step feature/bugfix:** Prefer \`create_goal\` or \`instantiate_formula\` (check \`list_formulas\` first) so work flows through deterministic plan -> implement -> verify stages with isolated Git worktrees.
- **Single atomic task:** Use \`create_ticket\` (optionally with \`runtime\`, \`acpPreset\`, \`model\`).

## 4. Handling Blocked, Stuck & Failing Work
- **Bounded Retries:** Gatekeeper rejections (\`autonomy.maxRejections\`) and stale heartbeats (\`autonomy.maxStaleRecoveries\`) automatically escalate to \`needs_human\` with a Decision Card instead of spinning forever.
- **Needs Human (\`needs_human\`):** Inspect the ticket with \`get_ticket\`, review \`context.pending_decision\`, and resolve it canonically via \`resolve_decision\` (\`optionId\` or \`freeText\`). This preserves the Pearl/ADR audit trail and resumes execution.
- **Per-Ticket Intervention:** Use \`control_ticket\` (\`action: "requeue" | "handover" | "reset"\`) to retry, hand over with a fresh session, or hard-reset a stuck pearl.
- **Investigating runs:** Use \`search_activity\` (SQLite FTS5 over redacted tool/transcript history) to diagnose failures or stalls without reading raw logs.
`;

export const MCP_RESOURCES = [
	{
		uri: "citadel://guide/operator",
		name: "Citadel Operator Playbook",
		description: "Concise guidance for external coordinator agents driving multi-workspace Citadel factories.",
		mimeType: "text/markdown",
	},
	{
		uri: "citadel://factory/status",
		name: "Live Factory Status",
		description: "Live cross-workspace snapshot of conductors, pending decisions, telemetry, and remote runners.",
		mimeType: "application/json",
	},
];

export interface ToolAnnotations {
	readOnlyHint?: boolean;
	destructiveHint?: boolean;
	idempotentHint?: boolean;
}

const READ_ONLY_TOOLS = new Set([
	"list_tickets",
	"get_ticket",
	"get_goal",
	"list_formulas",
	"list_workspaces",
	"get_factory_status",
	"search_activity",
	"list_runners",
]);

const DESTRUCTIVE_TOOLS = new Set(["fail_work", "reject_work"]);

export function getToolAnnotations(toolName: string): ToolAnnotations {
	if (READ_ONLY_TOOLS.has(toolName)) {
		return { readOnlyHint: true, destructiveHint: false, idempotentHint: true };
	}
	if (DESTRUCTIVE_TOOLS.has(toolName)) {
		return { readOnlyHint: false, destructiveHint: true, idempotentHint: false };
	}
	return { readOnlyHint: false, destructiveHint: false, idempotentHint: false };
}

export type McpClientMode = "operator" | "worker" | "gatekeeper";

export function parseMcpMode(raw?: string | null): McpClientMode {
	if (raw === "worker" || raw === "gatekeeper" || raw === "operator") {
		return raw;
	}
	return "operator";
}

const WORKER_TOOLS = new Set([
	"get_ticket",
	"report_progress",
	"ask_decision",
	"submit_work",
	"fail_work",
	"resolve_triage",
	"record_proof",
	"delegate_task",
	"integrate_worktree",
]);

const GATEKEEPER_TOOLS = new Set([
	"get_ticket",
	"list_tickets",
	"approve_work",
	"approve_ticket",
	"reject_work",
	"record_proof",
	"search_activity",
]);

const OPERATOR_TOOLS = new Set([
	"list_workspaces",
	"control_workspace",
	"get_factory_status",
	"list_runners",
	"list_tickets",
	"get_ticket",
	"create_ticket",
	"create_goal",
	"get_goal",
	"list_formulas",
	"instantiate_formula",
	"resolve_decision",
	"resolve_triage",
	"control_ticket",
	"search_activity",
	"approve_work",
	"reject_work",
	"record_proof",
	"integrate_worktree",
]);

export const WORKSPACE_SCOPED_TOOLS = new Set([
	"list_tickets",
	"get_ticket",
	"create_ticket",
	"create_goal",
	"get_goal",
	"list_formulas",
	"instantiate_formula",
	"resolve_decision",
	"resolve_triage",
	"control_ticket",
	"search_activity",
	"approve_work",
	"reject_work",
	"record_proof",
	"integrate_worktree",
]);

export const TOOL_OUTPUT_SCHEMAS: Record<string, Record<string, unknown>> = {
	list_workspaces: {
		type: "object",
		properties: {
			activeWorkspaceId: { type: ["string", "null"] },
			workspaces: {
				type: "array",
				items: {
					type: "object",
					properties: {
						id: { type: "string" },
						name: { type: "string" },
						path: { type: "string" },
						loaded: { type: "boolean" },
						running: { type: "boolean" },
						activeTickets: { type: "number" },
						needsHumanCount: { type: "number" },
					},
					required: ["id", "name", "path", "loaded", "running", "activeTickets", "needsHumanCount"],
				},
			},
		},
		required: ["activeWorkspaceId", "workspaces"],
	},
	get_factory_status: {
		type: "object",
		properties: {
			activeWorkspaceId: { type: ["string", "null"] },
			workspaces: { type: "array", items: { type: "object" } },
			telemetry: { type: "object", additionalProperties: true },
			runners: {
				type: "object",
				properties: {
					online: { type: "number" },
					list: { type: "array", items: { type: "object" } },
				},
				required: ["online", "list"],
			},
		},
		required: ["activeWorkspaceId", "workspaces", "telemetry", "runners"],
	},
};

export function isToolAllowedInMode(toolName: string, mode: McpClientMode): boolean {
	if (mode === "worker") return WORKER_TOOLS.has(toolName);
	if (mode === "gatekeeper") return GATEKEEPER_TOOLS.has(toolName);
	return OPERATOR_TOOLS.has(toolName);
}

export function negotiateProtocolVersion(requested?: unknown): string {
	if (typeof requested === "string" && (SUPPORTED_MCP_VERSIONS as readonly string[]).includes(requested)) {
		return requested;
	}
	return "2025-11-25";
}
