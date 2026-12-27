import type { CitadelConfig } from "../config/schema";
import type { PearlsClient } from "../core/pearls";
import type { RunnerHub } from "../daemon/runner-hub";
import { ACPRuntime, type ACPRuntimeOptions } from "./acp";
import { AISDKRuntime } from "./ai-sdk";
import { RemoteWorkerRuntime, type RemoteWorkerRuntimeOptions } from "./remote";
import { DockerSandboxRuntime, buildDockerSandboxArgs, type DockerSandboxOptions } from "./sandbox";
import type { AcpPresetName, WorkerRuntime } from "./types";

export * from "./types";
export { AISDKRuntime } from "./ai-sdk";
export { ACPRuntime, type ACPRuntimeOptions } from "./acp";
export { RemoteWorkerRuntime, type RemoteWorkerRuntimeOptions } from "./remote";
export { DockerSandboxRuntime, buildDockerSandboxArgs, type DockerSandboxOptions } from "./sandbox";

export interface RuntimeAgentConfig {
	runtime?: "ai-sdk" | "acp" | "docker-sandbox" | "remote";
	remoteRuntime?: "ai-sdk" | "acp" | "docker-sandbox";
	runnerTags?: string[];
	runnerId?: string;
	provider?: string;
	model?: string;
	acpPreset?: AcpPresetName;
	acpCommand?: string;
	acpArgs?: string[];
	acpEnv?: Record<string, string>;
}

export interface RuntimeOverride {
	runtime?: "ai-sdk" | "acp" | "docker-sandbox" | "remote";
	remoteRuntime?: "ai-sdk" | "acp" | "docker-sandbox";
	runnerTags?: string[];
	runnerId?: string;
	acpPreset?: AcpPresetName;
	acpCommand?: string;
	acpArgs?: string[];
	model?: string;
	effort?: import("./types").ReasoningEffort;
}

export class RuntimeRegistry {
	private customRuntimes = new Map<string, WorkerRuntime>();
	private runnerHub?: RunnerHub;
	private getDaemonUrl?: () => string;

	register(name: string, runtime: WorkerRuntime): void {
		this.customRuntimes.set(name, runtime);
	}

	setRunnerHub(runnerHub: RunnerHub, getDaemonUrl: () => string): void {
		this.runnerHub = runnerHub;
		this.getDaemonUrl = getDaemonUrl;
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

		if (runtimeName === "remote") {
			if (!this.runnerHub || !this.getDaemonUrl) {
				throw new Error(
					`Role "${role}" is configured with runtime "remote", but no RunnerHub is attached to this Conductor.`,
				);
			}
			return new RemoteWorkerRuntime({
				runnerHub: this.runnerHub,
				getDaemonUrl: this.getDaemonUrl,
				remoteRuntime: override?.remoteRuntime || roleConfig?.remoteRuntime,
				runnerTags: override?.runnerTags || roleConfig?.runnerTags,
				runnerId: override?.runnerId || roleConfig?.runnerId,
				acpPreset: preset,
				acpCommand: command,
				acpArgs: args,
				acpEnv: roleConfig?.acpEnv,
				provider: roleConfig?.provider,
				model: override?.model || roleConfig?.model,
			});
		}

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
