import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { logger } from "../core/logger";
import type { RunnerHub } from "../daemon/runner-hub";
import type {
	AcpPresetName,
	RuntimeExecutionRequest,
	RuntimeExecutionResult,
	WorkerRuntime,
} from "./types";

export interface RemoteWorkerRuntimeOptions {
	runnerHub: RunnerHub;
	getDaemonUrl: () => string;
	remoteRuntime?: "ai-sdk" | "acp" | "docker-sandbox";
	runnerTags?: string[];
	runnerId?: string;
	acpPreset?: AcpPresetName;
	acpCommand?: string;
	acpArgs?: string[];
	acpEnv?: Record<string, string>;
	provider?: string;
	model?: string;
}

export function runGit(cwd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
	const res = spawnSync("git", args, { cwd, encoding: "utf-8" });
	return {
		ok: res.status === 0,
		stdout: (res.stdout || "").trim(),
		stderr: (res.stderr || "").trim(),
	};
}

export class RemoteWorkerRuntime implements WorkerRuntime {
	public readonly name = "remote";
	private options: RemoteWorkerRuntimeOptions;

	constructor(options: RemoteWorkerRuntimeOptions) {
		this.options = options;
	}

	public async execute(
		req: RuntimeExecutionRequest,
		signal?: AbortSignal,
	): Promise<RuntimeExecutionResult> {
		const { runnerHub, getDaemonUrl } = this.options;
		const runner = runnerHub.selectRunner({
			tags: this.options.runnerTags,
			runnerId: this.options.runnerId,
		});

		if (!runner) {
			const filterDesc = [
				this.options.runnerId ? `runnerId=${this.options.runnerId}` : "",
				this.options.runnerTags?.length ? `tags=[${this.options.runnerTags.join(",")}]` : "",
			]
				.filter(Boolean)
				.join(", ");
			return {
				status: "failed",
				error: `No connected remote runner available${filterDesc ? ` matching ${filterDesc}` : ""}.`,
			};
		}

		const headRes = runGit(req.workspacePath, ["rev-parse", "HEAD"]);
		if (!headRes.ok || !headRes.stdout) {
			return {
				status: "failed",
				error: `Failed to resolve HEAD in ${req.workspacePath}: ${headRes.stderr}`,
			};
		}
		const baseSha = headRes.stdout;
		const jobId = `job_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
		const bundleDir = join(tmpdir(), "citadel-runner-bundles");
		mkdirSync(bundleDir, { recursive: true });
		const baseBundlePath = join(bundleDir, `${jobId}-base.bundle`);

		const createBundle = runGit(req.workspacePath, ["bundle", "create", baseBundlePath, "HEAD"]);
		if (!createBundle.ok) {
			return {
				status: "failed",
				error: `Failed to create git bundle: ${createBundle.stderr}`,
			};
		}

		runnerHub.registerBaseBundle(jobId, baseBundlePath);
		const daemonUrl = getDaemonUrl().replace(/\/+$/, "");
		const bundleUrl = `${daemonUrl}/api/runners/jobs/${jobId}/bundle`;
		const mcpUrl = `${daemonUrl}/mcp`;

		logger.info(
			`[RemoteRuntime] Dispatching ${req.pearl.id} (${jobId}) to runner "${runner.name}" (${runner.runnerId})`,
		);

		try {
			const result = await runnerHub.dispatchJob(
				runner.runnerId,
				{
					jobId,
					pearl: req.pearl,
					role: req.role,
					prompt: req.prompt,
					systemInstructions: req.systemInstructions,
					agentConfig: {
						runtime: this.options.remoteRuntime || "acp",
						acpPreset: this.options.acpPreset,
						acpCommand: this.options.acpCommand,
						acpArgs: this.options.acpArgs,
						acpEnv: this.options.acpEnv,
						provider: this.options.provider,
						model: req.model || this.options.model,
						effort: req.effort,
					},
					baseSha,
					bundleUrl,
					uploadUrl: bundleUrl,
					mcpUrl,
				},
				{
					onUpdate: req.onUpdate,
					onPermissionRequest: req.onPermissionRequest,
				},
				signal,
			);

			if (result.status !== "completed") {
				return {
					status: "failed",
					output: result.output,
					error: result.error || `Remote job ${result.status}`,
				};
			}

			if (result.hasBundle) {
				const deltaPath = runnerHub.getDeltaBundlePath(jobId);
				if (!deltaPath || !existsSync(deltaPath)) {
					return {
						status: "failed",
						error: `Remote runner reported hasBundle=true, but no delta bundle was uploaded for ${jobId}.`,
					};
				}

				const fetchRes = runGit(req.workspacePath, ["fetch", deltaPath, "HEAD"]);
				if (!fetchRes.ok) {
					return {
						status: "failed",
						error: `Failed to fetch delta bundle into workspace: ${fetchRes.stderr}`,
					};
				}

				const ffRes = runGit(req.workspacePath, ["merge", "--ff-only", "FETCH_HEAD"]);
				if (!ffRes.ok) {
					const resetRes = runGit(req.workspacePath, ["reset", "--hard", "FETCH_HEAD"]);
					if (!resetRes.ok) {
						return {
							status: "failed",
							error: `Failed to apply delta bundle commits: ${ffRes.stderr || resetRes.stderr}`,
						};
					}
				}
			}

			return {
				status: "completed",
				output: result.output,
			};
		} catch (err) {
			return {
				status: "failed",
				error: err instanceof Error ? err.message : String(err),
			};
		} finally {
			const deltaPath = runnerHub.getDeltaBundlePath(jobId);
			runnerHub.clearJobBundles(jobId);
			if (existsSync(baseBundlePath)) {
				rmSync(baseBundlePath, { force: true });
			}
			if (deltaPath && existsSync(deltaPath)) {
				rmSync(deltaPath, { force: true });
			}
		}
	}
}
