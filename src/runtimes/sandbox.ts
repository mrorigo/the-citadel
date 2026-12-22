import { ACPRuntime } from "./acp";
import {
	ACP_PRESETS,
	type AcpPresetName,
	type RuntimeExecutionRequest,
	type RuntimeExecutionResult,
	type WorkerRuntime,
} from "./types";

export interface DockerSandboxOptions {
	image?: string;
	preset?: AcpPresetName;
	command?: string;
	args?: string[];
	envKeys?: string[];
	network?: "bridge" | "none";
}

export function buildDockerSandboxArgs(
	workspacePath: string,
	options: DockerSandboxOptions = {},
): string[] {
	const image = options.image || "citadel-sandbox:latest";
	const inner = options.command
		? { command: options.command, args: options.args || [] }
		: ACP_PRESETS[options.preset || "claude-code"];

	const dockerArgs = [
		"run",
		"--rm",
		"-i",
		"--network",
		options.network || "bridge",
		"-v",
		`${workspacePath}:/workspace`,
		"-w",
		"/workspace",
	];

	for (const key of options.envKeys || [
		"ANTHROPIC_API_KEY",
		"OPENAI_API_KEY",
		"GEMINI_API_KEY",
		"GITHUB_TOKEN",
	]) {
		if (process.env[key]) {
			dockerArgs.push("-e", key);
		}
	}

	dockerArgs.push(image, inner.command, ...inner.args);
	return dockerArgs;
}

/**
 * Runs an ACP-compatible WorkerRuntime inside an ephemeral Docker container
 * mounted strictly to the ticket's isolated git worktree (/workspace).
 */
export class DockerSandboxRuntime implements WorkerRuntime {
	public readonly name = "docker-sandbox";
	private options: DockerSandboxOptions;

	constructor(options: DockerSandboxOptions = {}) {
		this.options = options;
	}

	async execute(
		req: RuntimeExecutionRequest,
		signal?: AbortSignal,
	): Promise<RuntimeExecutionResult> {
		const dockerArgs = buildDockerSandboxArgs(req.workspacePath, this.options);
		const acp = new ACPRuntime({
			command: "docker",
			args: dockerArgs,
		});

		return acp.execute(
			{
				...req,
				workspacePath: "/workspace",
			},
			signal,
		);
	}
}
