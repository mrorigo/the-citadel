import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
	type AgentApp,
	PROTOCOL_VERSION,
	type Stream,
	client,
	ndJsonStream,
} from "@agentclientprotocol/sdk";
import { getConfig } from "../config";
import { logger } from "../core/logger";
import {
	ACP_PRESETS,
	type AcpPresetName,
	type RuntimeExecutionRequest,
	type RuntimeExecutionResult,
	type RuntimeMcpServerConfig,
	type RuntimePermissionRequest,
	type WorkerRuntime,
} from "./types";

const PRESET_LOCAL_BINARIES: Partial<Record<AcpPresetName, string>> = {
	codex: "codex-acp",
	"claude-code": "claude-agent-acp",
};

function findBinaryOnPath(bin: string): string | null {
	try {
		const res = spawnSync(process.platform === "win32" ? "where" : "which", [bin], {
			encoding: "utf-8",
		});
		if (res.status === 0 && res.stdout?.trim()) {
			return res.stdout.trim().split(/\r?\n/)[0] || null;
		}
	} catch {
		// ignore lookup errors
	}
	return null;
}

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const CITADEL_CLI_PATH = resolve(THIS_DIR, "../cli.ts");

export interface ACPRuntimeOptions {
	preset?: AcpPresetName;
	command?: string;
	args?: string[];
	env?: Record<string, string>;
	/** Optional in-process AgentApp or prebuilt Stream for deterministic tests */
	target?: Stream | AgentApp;
}

export function toAcpMcpServers(
	servers: RuntimeMcpServerConfig[] = [],
	supportsHttp = true,
) {
	const mapped: Array<
		| {
				name: string;
				command: string;
				args: string[];
				env: Array<{ name: string; value: string }>;
		  }
		| {
				type: "http";
				name: string;
				url: string;
				headers: Array<{ name: string; value: string }>;
		  }
	> = [];

	for (const s of servers) {
		if (s.command) {
			mapped.push({
				name: s.name,
				command: s.command,
				args: s.args || [],
				env: Object.entries(s.env || {}).map(([name, value]) => ({ name, value })),
			});
		} else if (s.url) {
			if (supportsHttp) {
				mapped.push({
					type: "http",
					name: s.name,
					url: s.url,
					headers: Object.entries(s.headers || {}).map(([name, value]) => ({ name, value })),
				});
			} else {
				const auth = s.headers?.Authorization || s.headers?.authorization || "";
				const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
				const env: Array<{ name: string; value: string }> = token
					? [{ name: "CITADEL_MCP_TOKEN", value: token }]
					: [];
				mapped.push({
					name: s.name,
					command: "bun",
					args: [CITADEL_CLI_PATH, "mcp-stdio", "--url", s.url],
					env,
				});
			}
		}
	}
	return mapped;
}

export class ACPRuntime implements WorkerRuntime {
	public readonly name = "acp";
	private options: ACPRuntimeOptions;

	constructor(options: ACPRuntimeOptions = {}) {
		this.options = options;
	}

	private resolveWorktreeGitCommonDir(workspacePath: string): string | null {
		try {
			const dotGit = join(workspacePath, ".git");
			if (!existsSync(dotGit) || !statSync(dotGit).isFile()) return null;
			const content = readFileSync(dotGit, "utf-8").trim();
			const match = content.match(/^gitdir:\s*(.+)$/m);
			if (!match?.[1]) return null;
			const gitDir = resolve(workspacePath, match[1].trim());
			// .git/worktrees/<name> -> common .git directory is two levels up
			const commonDir = resolve(gitDir, "..", "..");
			return existsSync(commonDir) ? realpathSync(commonDir) : null;
		} catch {
			return null;
		}
	}

	private resolveCommand(
		model?: string,
		workspacePath?: string,
		effort?: string,
	): {
		command: string;
		args: string[];
		modelAppliedViaCli: boolean;
	} {
		const presetName: AcpPresetName = this.options.preset || "claude-code";
		let base: { command: string; args: string[] };
		if (this.options.command) {
			base = { command: this.options.command, args: [...(this.options.args || [])] };
		} else {
			const localBinName = PRESET_LOCAL_BINARIES[presetName];
			const localBinPath = localBinName ? findBinaryOnPath(localBinName) : null;
			base = localBinPath
				? { command: localBinPath, args: [] }
				: {
						command: ACP_PRESETS[presetName].command,
						args: [...ACP_PRESETS[presetName].args],
					};
		}

		// For `ollama launch ...`, pass `-m <model>` directly to Ollama so it
		// configures the local model for the launched integration automatically.
		let modelAppliedViaCli = false;
		if (
			model &&
			base.command === "ollama" &&
			base.args[0] === "launch" &&
			!base.args.includes("-m") &&
			!base.args.includes("--model")
		) {
			base.args.splice(1, 0, "-m", model);
			modelAppliedViaCli = true;
		}

		const isCodex =
			this.options.preset === "codex" ||
			base.command.includes("codex-acp") ||
			base.args.some((a) => a.includes("codex-acp"));

		// When running codex-acp inside a Git worktree, `.git` points to the parent
		// repo's `.git/worktrees/<name>` directory outside `cwd`. Grant Codex's
		// workspace-write sandbox write access to that common `.git` dir so
		// `git add` / `git commit` can create `index.lock` and update worktree refs.
		if (workspacePath && isCodex) {
			const gitCommonDir = this.resolveWorktreeGitCommonDir(workspacePath);
			if (gitCommonDir) {
				base.args.push(
					"-c",
					`sandbox_workspace_write.writable_roots=${JSON.stringify([gitCommonDir])}`,
				);
			}
		}

		// Pass reasoning effort at launch time for Codex ACP as well as via session/set_config_option.
		if (effort && isCodex) {
			base.args.push("-c", `model_reasoning_effort=${JSON.stringify(effort)}`);
		}

		return { ...base, modelAppliedViaCli };
	}

	async execute(
		req: RuntimeExecutionRequest,
		signal?: AbortSignal,
	): Promise<RuntimeExecutionResult> {
		let child: ReturnType<typeof spawn> | null = null;
		let target: Stream | AgentApp;
		let stderrBuf = "";
		let modelAppliedViaCli = false;

		if (this.options.target) {
			target = this.options.target;
		} else {
			const resolved = this.resolveCommand(req.model, req.workspacePath, req.effort);
			const { command, args } = resolved;
			modelAppliedViaCli = resolved.modelAppliedViaCli;
			logger.info(`[ACPRuntime] Spawning ACP agent: ${command} ${args.join(" ")}`, {
				pearlId: req.pearl.id,
				cwd: req.workspacePath,
			});

			child = spawn(command, args, {
				cwd: req.workspacePath,
				stdio: ["pipe", "pipe", "pipe"],
				env: { ...process.env, ...(this.options.env || {}) },
			});

			child.stderr?.on("data", (chunk) => {
				stderrBuf += chunk.toString();
			});

			if (!child.stdin || !child.stdout) {
				child.kill();
				return {
					status: "failed",
					error: `Failed to open stdio pipes for ACP command: ${command}`,
				};
			}

			const output = Writable.toWeb(child.stdin) as WritableStream<Uint8Array>;
			const input = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
			target = ndJsonStream(output, input);
		}

		let collectedText = "";
		let needsHumanTriggered = false;
		let activeSessionId: string | undefined;
		let prevContextUsed = 0;
		let accInputTokens = 0;
		let accCachedInputTokens = 0;
		let accOutputTokens = 0;

		const app = client()
			.onNotification("session/update", ({ params }) => {
				const update = params.update;
				if (!update) return;

				if (update.sessionUpdate === "agent_message_chunk") {
					const text = update.content?.type === "text" ? update.content.text : "";
					collectedText += text;
					req.onUpdate?.({ kind: "text", content: text, raw: update });
				} else if (update.sessionUpdate === "agent_thought_chunk") {
					const text = update.content?.type === "text" ? update.content.text : "";
					req.onUpdate?.({ kind: "thought", content: text, raw: update });
				} else if (update.sessionUpdate === "tool_call") {
					const rawUpdate = update as Record<string, any>;
					const rawInput = rawUpdate.rawInput;
					const rawCmd = rawInput?.command ?? rawInput?.cmd;
					let inputText: string | undefined = Array.isArray(rawCmd)
						? rawCmd.map(String).join(" ")
						: typeof rawCmd === "string" && rawCmd.trim()
							? rawCmd
							: undefined;
					if (!inputText && rawInput && typeof rawInput === "object") {
						for (const key of ["code", "script", "input", "source", "patch", "query", "path"]) {
							const val = rawInput[key];
							if (typeof val === "string" && val.trim()) {
								inputText = val;
								break;
							}
						}
						if (!inputText && Object.keys(rawInput).length > 0) {
							try {
								inputText = JSON.stringify(rawInput, null, 2);
							} catch {
								// ignore non-serializable payload
							}
						}
					} else if (!inputText && typeof rawInput === "string" && rawInput.trim()) {
						inputText = rawInput;
					}
					if (inputText && inputText.length > 4000) {
						inputText = `${inputText.slice(0, 4000)}\n...(truncated)`;
					}
					const resolvedName =
						(typeof update.title === "string" && update.title.trim()) ||
						(typeof rawUpdate.name === "string" && rawUpdate.name.trim()) ||
						(typeof rawUpdate.kind === "string" && rawUpdate.kind.trim()) ||
						undefined;
					req.onUpdate?.({
						kind: "tool_call",
						toolName: resolvedName,
						content: inputText,
						toolCallId: update.toolCallId,
						status: update.status,
						raw: update,
					});
				} else if (update.sessionUpdate === "tool_call_update") {
					const rawUpdate = update as Record<string, any>;
					const textParts: string[] = [];
					if (Array.isArray(rawUpdate.content)) {
						for (const item of rawUpdate.content) {
							const text = item?.content?.text ?? item?.text;
							if (typeof text === "string" && text.trim()) textParts.push(text.trim());
						}
					}
					// Skip noisy intermediate frames with no output text, no path, and no terminal status
					const status = update.status ?? undefined;
					const locPath = Array.isArray(rawUpdate.locations)
						? rawUpdate.locations[0]?.path
						: undefined;
					const isTerminalStatus = status === "completed" || status === "failed";
					if (textParts.length === 0 && !locPath && !isTerminalStatus) {
						return;
					}
					const joinedText = textParts.join("\n");
					const truncatedText =
						joinedText.length > 4000
							? `${joinedText.slice(0, 1500)}\n… (${joinedText.length - 4000} chars omitted) …\n${joinedText.slice(-2500)}`
							: joinedText;
					const summary =
						truncatedText ||
						(locPath ? `${status || "updated"}: ${locPath}` : status || "completed");
					req.onUpdate?.({
						kind: "tool_result",
						toolCallId: update.toolCallId,
						status,
						content: summary,
						raw: update,
					});
				} else if (update.sessionUpdate === "plan") {
					const entries = (update as Record<string, any>).entries;
					const summary = Array.isArray(entries)
						? `Plan updated (${entries.length} step${entries.length === 1 ? "" : "s"})`
						: "Plan updated";
					req.onUpdate?.({ kind: "plan", content: summary, raw: update });
				} else if (update.sessionUpdate === "config_option_update") {
					const opts = (update as Record<string, any>).configOptions;
					const summary = Array.isArray(opts)
						? `Session: ${opts
								.filter((o: any) => o?.id && o?.currentValue)
								.map((o: any) => `${o.id}=${o.currentValue}`)
								.join(", ")}`
						: "Session config updated";
					req.onUpdate?.({ kind: "raw", content: summary });
				} else if (update.sessionUpdate === "usage_update") {
					const u = update as Record<string, any>;
					const used = typeof u.used === "number" ? u.used : 0;
					const size = typeof u.size === "number" ? u.size : 0;
					const costUsd =
						typeof u.cost?.amount === "number"
							? u.cost.amount
							: typeof u.costUsd === "number"
								? u.costUsd
								: undefined;
					let inputTokens = typeof u.inputTokens === "number" ? u.inputTokens : undefined;
					let cachedInputTokens =
						typeof u.cachedInputTokens === "number" ? u.cachedInputTokens : undefined;
					let outputTokens = typeof u.outputTokens === "number" ? u.outputTokens : undefined;

					// When the ACP server only reports aggregate context occupancy (`used`),
					// accumulate per-step cached prefix re-reads and new uncached/output deltas.
					if (inputTokens === undefined && outputTokens === undefined && used > 0) {
						if (prevContextUsed === 0) {
							accInputTokens += used;
							prevContextUsed = used;
						} else if (used > prevContextUsed) {
							const delta = used - prevContextUsed;
							accCachedInputTokens += prevContextUsed;
							accInputTokens += delta * 0.75;
							accOutputTokens += delta * 0.25;
							prevContextUsed = used;
						} else if (used < prevContextUsed) {
							// Context compaction or reset
							accInputTokens += used;
							prevContextUsed = used;
						}
						inputTokens = Math.round(accInputTokens);
						cachedInputTokens = Math.round(accCachedInputTokens);
						outputTokens = Math.round(accOutputTokens);
					}

					const rateLimitResetAt =
						typeof u.rateLimitResetAt === "number" ? u.rateLimitResetAt : undefined;
					const pct = size > 0 ? Math.round((used / size) * 100) : 0;
					const fmt = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
					req.onUpdate?.({
						kind: "raw",
						content: size > 0 ? `Context: ${fmt(used)} / ${fmt(size)} (${pct}%)` : `Context: ${fmt(used)} tokens`,
						usage: {
							usedTokens: used,
							contextSize: size > 0 ? size : undefined,
							inputTokens,
							cachedInputTokens,
							outputTokens,
							costUsd,
							rateLimitResetAt,
						},
					});
				} else if (update.sessionUpdate === "session_info_update") {
					const status = (update as Record<string, any>)._meta?.codex?.threadStatus?.type;
					if (status) {
						const isRateLimited =
							typeof status === "string" && /rate.?limit|quota|429/i.test(status);
						req.onUpdate?.({
							kind: "raw",
							content: `Thread: ${status}`,
							activityState: isRateLimited ? "rate_limited" : undefined,
						});
					}
				} else if (update.sessionUpdate !== "available_commands_update") {
					req.onUpdate?.({ kind: "raw", content: `Event: ${update.sessionUpdate}` });
				}
			})
			.onRequest("session/request_permission", async ({ params }) => {
				const options = (params.options || []).map((o) => ({
					optionId: o.optionId,
					name: o.name,
					kind: o.kind,
				}));

				const permReq: RuntimePermissionRequest = {
					sessionId: params.sessionId,
					toolName: params.toolCall?.title ?? undefined,
					title: params.toolCall?.title ?? undefined,
					paths: params.toolCall?.locations?.map((l) => l.path) || [],
					options,
				};

				if (req.onPermissionRequest) {
					const decision = await req.onPermissionRequest(permReq);
					if (decision.decision === "allow") {
						const allowOpt =
							options.find((o) => o.optionId === decision.optionId) ||
							options.find((o) => o.kind === "allow_once" || o.kind === "allow_always") ||
							options[0];
						if (allowOpt) {
							return { outcome: { outcome: "selected", optionId: allowOpt.optionId } };
						}
					}
					if (decision.decision === "needs_human") {
						needsHumanTriggered = true;
					}
					const rejectOpt = options.find(
						(o) => o.kind === "reject_once" || o.kind === "reject_always",
					);
					if (rejectOpt && decision.decision === "deny") {
						return { outcome: { outcome: "selected", optionId: rejectOpt.optionId } };
					}
					return { outcome: { outcome: "cancelled" } };
				}

				// Default policy when no handler is provided: allow_once inside isolated worktree
				const defaultAllow =
					options.find((o) => o.kind === "allow_once" || o.kind === "allow_always") ||
					options[0];
				if (defaultAllow) {
					return { outcome: { outcome: "selected", optionId: defaultAllow.optionId } };
				}
				return { outcome: { outcome: "cancelled" } };
			});

		try {
			const result = await app.connectWith(target, async (cx) => {
				const initRes = await cx.request("initialize", {
					protocolVersion: PROTOCOL_VERSION,
					clientInfo: { name: "the-citadel", version: "0.13.0" },
					clientCapabilities: {},
				});

				const supportsHttpMcp = Boolean(initRes.agentCapabilities?.mcpCapabilities?.http);
				const mcpServers = toAcpMcpServers(req.mcpServers, supportsHttpMcp);
				const canLoadSession = Boolean(initRes.agentCapabilities?.loadSession);

				let promptText = req.prompt;
				if (req.systemInstructions) {
					promptText = `${req.systemInstructions}\n\n---\n\n${req.prompt}`;
				}

				if (req.resumeSessionId && canLoadSession) {
					await cx.request("session/load", {
						sessionId: req.resumeSessionId,
						cwd: req.workspacePath,
						mcpServers,
					});
					activeSessionId = req.resumeSessionId;
				} else {
					if (req.resumeSessionId && !canLoadSession) {
						promptText = `# RESUMED SESSION (Fresh Context Fallback)\nPrevious session ${req.resumeSessionId} could not be replayed because this agent does not support session/load. Continue from the current workspace state.\n\n${promptText}`;
					}
					const sessionRes = await cx.request<{ sessionId: string }>("session/new", {
						cwd: req.workspacePath,
						mcpServers,
					});
					activeSessionId = sessionRes.sessionId;
				}

				if (
					activeSessionId &&
					(this.options.preset === "codex" || this.options.args?.some((a) => a.includes("codex-acp")))
				) {
					try {
						await cx.request("session/set_config_option", {
							sessionId: activeSessionId,
							configId: "mode",
							value: "agent-full-access",
						});
					} catch {
						// Ignore if agent does not support mode config option
					}
				}

				if (req.model && activeSessionId && !modelAppliedViaCli) {
					try {
						await cx.request("session/set_config_option", {
							sessionId: activeSessionId,
							configId: "model",
							value: req.model,
						});
					} catch {
						try {
							await cx.request("session/set_model", {
								sessionId: activeSessionId,
								modelId: req.model,
							});
						} catch (modelErr) {
							logger.debug(
								`[ACPRuntime] model override (${req.model}) not supported or failed: ${String(modelErr)}`,
							);
						}
					}
				}

				if (req.effort && activeSessionId) {
					const isCodex =
						this.options.preset === "codex" ||
						Boolean(this.options.args?.some((a) => a.includes("codex-acp")));
					const candidateIds = isCodex
						? ["reasoning_effort", "effort"]
						: ["effort", "reasoning_effort"];
					let applied = false;
					let lastErr: unknown;
					for (const configId of candidateIds) {
						try {
							await cx.request("session/set_config_option", {
								sessionId: activeSessionId,
								configId,
								value: req.effort,
							});
							applied = true;
							break;
						} catch (effortErr) {
							lastErr = effortErr;
						}
					}
					if (!applied) {
						logger.warn(
							`[ACPRuntime] effort override (${req.effort}) not supported or failed: ${String(lastErr)}`,
						);
					}
				}

				const onAbort = () => {
					if (signal?.reason === "needs_human") {
						needsHumanTriggered = true;
					}
					if (activeSessionId) {
						void cx.notify("session/cancel", { sessionId: activeSessionId }).catch(() => {});
					}
					if (child && child.exitCode === null && !child.killed) {
						child.kill("SIGTERM");
					}
				};
				if (signal?.aborted) {
					onAbort();
					return {
						status: "failed" as const,
						sessionId: activeSessionId,
						error: "Execution aborted before prompt",
					};
				}
				signal?.addEventListener("abort", onAbort, { once: true });

				try {
					const promptRes = await cx.request<{ stopReason?: string }>("session/prompt", {
						sessionId: activeSessionId,
						prompt: [{ type: "text", text: promptText }],
					});

					return {
						status: needsHumanTriggered ? ("needs_human" as const) : ("completed" as const),
						sessionId: activeSessionId,
						stopReason: promptRes.stopReason,
						output: collectedText.trim() || undefined,
					};
				} finally {
					signal?.removeEventListener("abort", onAbort);
				}
			});

			return result;
		} catch (error: unknown) {
			if (needsHumanTriggered) {
				return {
					status: "needs_human",
					sessionId: activeSessionId,
					output: collectedText.trim() || undefined,
				};
			}
			const message = error instanceof Error ? error.message : String(error);
			logger.error(`[ACPRuntime] Execution failed for ${req.pearl.id}: ${message}`, {
				stderr: stderrBuf.slice(-1000),
			});
			return {
				status: "failed",
				sessionId: activeSessionId,
				error: stderrBuf ? `${message}\n${stderrBuf.slice(-500)}` : message,
			};
		} finally {
			if (child) {
				try {
					child.stdin?.end();
					child.stdout?.destroy();
					child.stderr?.destroy();
				} catch {
					// ignore stream cleanup errors
				}
				if (child.exitCode === null && !child.killed) {
					child.kill("SIGTERM");
					const proc = child;
					const killTimer = setTimeout(() => {
						if (proc.exitCode === null) {
							try {
								proc.kill("SIGKILL");
							} catch {
								// ignore
							}
						}
					}, 2000);
					killTimer.unref();
				}
				child.unref();
			}
		}
	}
}
