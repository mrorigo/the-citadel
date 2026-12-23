import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import dotenv from "dotenv";
import { logger } from "../core/logger";
import {
	clearGlobalSingleton,
	getGlobalSingleton,
	setGlobalSingleton,
} from "../core/registry";
import {
	type CitadelConfig,
	type CitadelConfigInput,
	ConfigSchema,
} from "./schema";

// Load .env immediately
dotenv.config({ quiet: true });

export const CONFIG_KEY = "config_cache";

export interface LoadConfigOptions {
	cwd?: string;
	allowDefault?: boolean;
	isolated?: boolean;
}

function interpolateEnv(value: unknown): unknown {
	if (typeof value === "string") {
		return value.replace(/\$\{([A-Z0-9_]+)\}/g, (_match, key: string) => process.env[key] ?? "");
	}
	if (Array.isArray(value)) {
		return value.map((item) => interpolateEnv(item));
	}
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value)) {
			out[k] = interpolateEnv(v);
		}
		return out;
	}
	return value;
}

export async function loadConfig(
	options?: LoadConfigOptions,
): Promise<CitadelConfig> {
	if (!options?.isolated) {
		const existing = getGlobalSingleton<CitadelConfig | null>(
			CONFIG_KEY,
			() => null,
		);
		if (existing) return existing;
	}

	// Load .citadel/config.json in baseDir
	const baseDir = options?.cwd || process.cwd();
	const configPath = resolve(baseDir, ".citadel", "config.json");
	let userConfig: Partial<CitadelConfig> = {};

	if (existsSync(configPath)) {
		try {
			const raw = readFileSync(configPath, "utf-8");
			userConfig = interpolateEnv(JSON.parse(raw)) as Partial<CitadelConfig>;
		} catch (error) {
			console.warn("Failed to load .citadel/config.json:", error);
		}
	} else if (options?.allowDefault) {
		userConfig = {
			agents: {
				worker: {
					provider: "anthropic",
					model: "claude-sonnet-4-5",
					runtime: "acp",
					acpPreset: "claude-code",
					minWorkers: 1,
					maxWorkers: 3,
					loadFactor: 1.0,
					maxRetries: 3,
					autoCloseEpics: false,
				},
			},
			pearls: {
				path: ".pearls",
				binary: "prl",
				autoSync: true,
			},
		};
	}

	// Merge with Env Vars (Env takes precedence over file default, config file takes precedence over code default)
	// Actually, typical pattern: Env > Config File > Default
	const rawConfig = {
		...userConfig,
		env: process.env.CITADEL_ENV || userConfig.env,
		providers: {
			// Start simple
			ollama: {
				baseURL:
					process.env.CITADEL_OLLAMA_BASE_URL ||
					userConfig.providers?.ollama?.baseURL,
				apiKey:
					process.env.CITADEL_OLLAMA_API_KEY ||
					userConfig.providers?.ollama?.apiKey,
				...userConfig.providers?.ollama,
			},
			openai: {
				apiKey:
					process.env.OPENAI_API_KEY || userConfig.providers?.openai?.apiKey,
				...userConfig.providers?.openai,
			},
			anthropic: {
				apiKey:
					process.env.ANTHROPIC_API_KEY ||
					userConfig.providers?.anthropic?.apiKey,
				...userConfig.providers?.anthropic,
			},
			...userConfig.providers,
		},
	};

	const parsed = ConfigSchema.safeParse(rawConfig);

	if (!parsed.success) {
		console.error("Configuration Error:", parsed.error.format());
		throw new Error("Invalid Citadel Configuration");
	}

	const config = parsed.data;
	if (!options?.isolated) {
		setGlobalSingleton(CONFIG_KEY, config);
	}
	logger.debug("[Config] Loaded from file/env");
	return config;
}

export function setConfig(config: CitadelConfigInput) {
	const parsed = ConfigSchema.parse(config);
	logger.debug("[Config] Manually set config");
	setGlobalSingleton(CONFIG_KEY, parsed);
}

export function resetConfig() {
	clearGlobalSingleton(CONFIG_KEY);
	logger.debug("[Config] Cache cleared");
}

export function getConfig(): CitadelConfig {
	const config = getGlobalSingleton<CitadelConfig | null>(
		CONFIG_KEY,
		() => null,
	);
	if (!config) {
		throw new Error("Config not loaded. Call loadConfig() first.");
	}
	return config;
}
