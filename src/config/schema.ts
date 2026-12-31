import { z } from "zod";

export const ConfigSchema = z.object({
	env: z.enum(["development", "production"]).default("development"),

	providers: z.object({
		openai: z
			.object({
				apiKey: z.string().optional(),
			})
			.optional(),
		anthropic: z
			.object({
				apiKey: z.string().optional(),
			})
			.optional(),
		ollama: z
			.object({
				baseURL: z.string().default("http://localhost:11434/v1"),
				apiKey: z.string().default("ollama"),
			})
			.optional(),
	}),

	agents: z.record(
		z.string(),
		z.object({
			provider: z.enum(["openai", "anthropic", "ollama"]),
			model: z.string(),
			kind: z.enum(["worker", "gatekeeper"]).optional(),
			readOnly: z.boolean().optional(),
			runtime: z.enum(["ai-sdk", "acp", "docker-sandbox", "remote"]).default("ai-sdk").optional(),
			remoteRuntime: z.enum(["ai-sdk", "acp", "docker-sandbox"]).optional(),
			runnerTags: z.array(z.string()).optional(),
			runnerId: z.string().optional(),
			acpPreset: z.enum(["claude-code", "codex", "gemini", "opencode", "ollama-opencode"]).optional(),
			acpCommand: z.string().optional(),
			acpArgs: z.array(z.string()).optional(),
			acpEnv: z.record(z.string(), z.string()).optional(),
			effort: z.enum(["low", "medium", "high", "xhigh"]).optional(),
			mcpTools: z.array(z.string()).optional(),
			mcpResources: z.record(z.string(), z.array(z.string())).optional(),
			minWorkers: z.number().default(1),
			maxWorkers: z.number().default(5),
			loadFactor: z.number().default(1.0),
			maxRetries: z.number().default(3),
			autoCloseEpics: z.boolean().default(true),
		}),
	),

	mcpServers: z
		.record(
			z.string(),
			z
				.object({
					command: z.string().optional(),
					args: z.array(z.string()).optional(),
					env: z.record(z.string(), z.string()).optional(),
					url: z.string().optional(),
					headers: z.record(z.string(), z.string()).optional(),
				})
				.refine((data) => data.command || data.url, {
					message:
						"MCP server must have either a command (stdio) or a url (http)",
				}),
		)
		.optional(),

	pearls: z.object({
		path: z.string().default(".pearls"),
		binary: z.string().default("prl"),
		autoSync: z.boolean().default(true),
	}),

	worktree: z
		.object({
			enabled: z.boolean().default(false),
			basePort: z.number().default(4200),
			setupCommand: z.string().optional(),
			parallelSlots: z.number().int().min(1).max(6).default(3).optional(),
		})
		.optional(),

	autonomy: z
		.object({
			preset: z
				.enum(["strict-review", "trusted-local", "lights-out-safe", "remote-worker-sandboxed"])
				.optional(),
			lightsOut: z.boolean().default(false),
			autoMerge: z.boolean().default(false),
			requireHumanApprovalOn: z
				.array(z.string())
				.default(["**/auth/**", "**/billing/**", "**/migrations/**"]),
			defaultSandboxForLightsOut: z.boolean().default(true),
			sandboxImage: z.string().default("citadel-sandbox:latest"),
			maxFilesChanged: z.number().int().positive().default(25),
			maxLinesChanged: z.number().int().positive().default(1000),
			maxRejections: z.number().int().min(1).default(4),
			maxTriageAttempts: z.number().int().min(0).max(3).default(1),
			triageRole: z.string().default("architect"),
			autoDraftGatekeeperLessons: z.boolean().default(false),
			maxCostUsdPerTicket: z.number().positive().optional(),
			maxCostUsdPerMolecule: z.number().positive().optional(),
			maxTokensPerMolecule: z.number().int().positive().optional(),
			staleHeartbeatSeconds: z.number().int().min(15).default(120),
			maxStaleRecoveries: z.number().int().min(0).default(1),
		})
		.optional(),

	bridge: z
		.object({
			maxLogs: z.number().default(1000),
		})
		.default({ maxLogs: 1000 }),

	context: z.object({
		maxHistoryMessages: z.number().default(50),
		maxToolResponseSize: z.number().default(50000), // Default character limit
		maxInspectContextSize: z.number().default(250000), // Max chars for inspect_result sub-agent
		offloadThresholds: z.record(z.string(), z.number()).default({}), // Per-server limits (e.g. { "web": 10000 })
		maxMessageSize: z.number().default(100000), // Max assistant message size
	}).default({
		maxHistoryMessages: 20,
		maxToolResponseSize: 50000,
		maxInspectContextSize: 250000,
		offloadThresholds: {},
		maxMessageSize: 100000,
	}),

	hooks: z.object({
		onPearlStart: z.any().optional(),
		onPearlDone: z.any().optional(),
		onMoleculeStart: z.any().optional(),
		onMoleculeDone: z.any().optional(),
	}).optional(),

	logging: z.object({
		path: z.string().optional(),
		level: z.enum(["debug", "info", "warn", "error"]).default("info"),
		fileEnabled: z.boolean().default(false),
		rotation: z.enum(["daily", "none"]).default("none"),
	}).optional(),

	notifications: z
		.object({
			enabled: z.boolean().default(false),
			quietMode: z.boolean().default(false),
			uiBaseUrl: z.string().optional(),
			callbackSecret: z.string().optional(),
			webhook: z
				.object({
					enabled: z.boolean().default(false),
					url: z.string().optional(),
					secret: z.string().optional(),
				})
				.optional(),
			telegram: z
				.object({
					enabled: z.boolean().default(false),
					botToken: z.string().optional(),
					chatId: z.string().optional(),
					pollEnabled: z.boolean().default(true),
				})
				.optional(),
			slack: z
				.object({
					enabled: z.boolean().default(false),
					webhookUrl: z.string().optional(),
					botToken: z.string().optional(),
					appToken: z.string().optional(),
					channelId: z.string().optional(),
				})
				.optional(),
		})
		.optional(),

	triggers: z
		.object({
			enabled: z.boolean().default(false),
			webhookSecret: z.string().optional(),
			webhooks: z
				.array(
					z.object({
						id: z.string(),
						enabled: z.boolean().default(true),
						source: z.enum(["github", "generic"]).default("github"),
						event: z.string().default("issues"),
						label: z.string().optional(),
						formula: z.string(),
						autonomyPreset: z
							.enum([
								"strict-review",
								"trusted-local",
								"lights-out-safe",
								"remote-worker-sandboxed",
							])
							.optional(),
						varsTemplate: z.record(z.string(), z.string()).optional(),
					}),
				)
				.default([]),
			schedules: z
				.array(
					z.object({
						id: z.string(),
						enabled: z.boolean().default(true),
						cron: z.string(),
						formula: z.string(),
						autonomyPreset: z
							.enum([
								"strict-review",
								"trusted-local",
								"lights-out-safe",
								"remote-worker-sandboxed",
							])
							.optional(),
						vars: z.record(z.string(), z.string()).default({}),
					}),
				)
				.default([]),
		})
		.optional(),
});

export type CitadelConfig = z.infer<typeof ConfigSchema>;
export type CitadelConfigInput = z.input<typeof ConfigSchema>;
export type AgentRole = string;

export function isGatekeeperRole(
	role: string,
	cfg?: { kind?: "worker" | "gatekeeper" },
): boolean {
	if (cfg?.kind) return cfg.kind === "gatekeeper";
	return role === "gatekeeper";
}

export function defineConfig(config: CitadelConfigInput): CitadelConfigInput {
	return config;
}
