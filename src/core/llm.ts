import { anthropic, createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI, openai } from "@ai-sdk/openai";
import type { LanguageModel } from "ai";
import { getConfig } from "../config";
import type { AgentRole } from "../config/schema";

export function getAgentModel(role: AgentRole, modelOverride?: string): LanguageModel {
	const config = getConfig();
	const agentConfig = config.agents[role];

	if (!agentConfig) {
		throw new Error(`No configuration found for agent role: ${role}`);
	}

	const provider = agentConfig.provider;
	const model = modelOverride?.trim() || agentConfig.model;

	switch (provider) {
		case "openai": {
			const openaiCfg = config.providers?.openai as
				| { apiKey?: string; baseURL?: string; baseUrl?: string }
				| undefined;
			const baseURL = openaiCfg?.baseURL || openaiCfg?.baseUrl;
			const apiKey = openaiCfg?.apiKey || process.env.OPENAI_API_KEY;
			if (baseURL || apiKey) {
				const client = createOpenAI({
					...(baseURL ? { baseURL } : {}),
					...(apiKey ? { apiKey } : {}),
				});
				return client.chat(model);
			}
			return openai.chat(model);
		}

		case "anthropic": {
			const apiKey = config.providers?.anthropic?.apiKey || process.env.ANTHROPIC_API_KEY;
			if (apiKey) {
				return createAnthropic({ apiKey })(model);
			}
			return anthropic(model);
		}

		case "ollama": {
			if (!config.providers?.ollama) {
				throw new Error("Ollama provider configuration is missing");
			}
			const ollama = createOpenAI({
				baseURL: config.providers.ollama.baseURL,
				apiKey: config.providers.ollama.apiKey,
			});
			return ollama.chat(model);
		}

		default:
			throw new Error(`Unsupported provider: ${provider}`);
	}
}
