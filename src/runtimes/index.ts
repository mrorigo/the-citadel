import type { CitadelConfig } from "../config/schema";
import type { PearlsClient } from "../core/pearls";
import { ACPRuntime, type ACPRuntimeOptions } from "./acp";
import { AISDKRuntime } from "./ai-sdk";
import { DockerSandboxRuntime, buildDockerSandboxArgs, type DockerSandboxOptions } from "./sandbox";
import type { AcpPresetName, WorkerRuntime } from "./types";

export * from "./types";
export { AISDKRuntime } from "./ai-sdk";
export { ACPRuntime, type ACPRuntimeOptions } from "./acp";
export { DockerSandboxRuntime, buildDockerSandboxArgs, type DockerSandboxOptions } from "./sandbox";

export interface RuntimeAgentConfig {
	runtime?: "ai-sdk" | "acp" | "docker-sandbox";
	acpPreset?: AcpPresetName;
	acpCommand?: string;
	acpArgs?: string[];
	acpEnv?: Record<string, string>;
}

export interface RuntimeOverride {
	runtime?: "ai-sdk" | "acp" | "docker-sandbox";
	acpPreset?: AcpPresetName;
	acpCommand?: string;
	acpArgs?: string[];
	model?: string;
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
		override?: RuntimeOverride,
	): WorkerRuntime {
		const roleConfig = config.agents[role] as RuntimeAgentConfig | undefined;
		const runtimeName = override?.runtime || roleConfig?.runtime || "ai-sdk";
		const preset = override?.acpPreset || roleConfig?.acpPreset;
		const command = override?.acpCommand || roleConfig?.acpCommand;
		const args = override?.acpArgs || roleConfig?.acpArgs;

		const custom = this.customRuntimes.get(runtimeName);
		if (custom) return custom;

		const forceSandbox =
			runtimeName === "docker-sandbox" ||
			(runtimeName === "acp" &&
				config.autonomy?.lightsOut === true &&
				config.autonomy?.defaultSandboxForLightsOut !== false);

		if (forceSandbox) {
			return new DockerSandboxRuntime({
				image: config.autonomy?.sandboxImage,
				preset,
				command,
				args,
			});
		}

		if (runtimeName === "acp") {
			return new ACPRuntime({
				preset,
				command,
				args,
				env: roleConfig?.acpEnv,
			});
		}

		return new AISDKRuntime(pearls);
	}
}
