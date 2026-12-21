import type { CitadelConfig } from "../config/schema";
import type { PearlsClient } from "../core/pearls";
import { ACPRuntime, type ACPRuntimeOptions } from "./acp";
import { AISDKRuntime } from "./ai-sdk";
import type { AcpPresetName, WorkerRuntime } from "./types";

export * from "./types";
export { AISDKRuntime } from "./ai-sdk";
export { ACPRuntime, type ACPRuntimeOptions } from "./acp";

export interface RuntimeAgentConfig {
	runtime?: "ai-sdk" | "acp";
	acpPreset?: AcpPresetName;
	acpCommand?: string;
	acpArgs?: string[];
	acpEnv?: Record<string, string>;
}

export class RuntimeRegistry {
	private customRuntimes = new Map<string, WorkerRuntime>();

	register(name: string, runtime: WorkerRuntime): void {
		this.customRuntimes.set(name, runtime);
	}

	resolve(
		role: string,
		config: CitadelConfig,
		pearls: PearlsClient,
	): WorkerRuntime {
		const roleConfig = config.agents[role] as RuntimeAgentConfig | undefined;
		const runtimeName = roleConfig?.runtime || "ai-sdk";

		const custom = this.customRuntimes.get(runtimeName);
		if (custom) return custom;

		if (runtimeName === "acp") {
			return new ACPRuntime({
				preset: roleConfig?.acpPreset,
				command: roleConfig?.acpCommand,
				args: roleConfig?.acpArgs,
				env: roleConfig?.acpEnv,
			});
		}

		return new AISDKRuntime(pearls);
	}
}
