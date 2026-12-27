import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { arch, freemem, hostname, loadavg, platform, tmpdir } from "node:os";
import { join } from "node:path";
import { logger } from "../core/logger";
import type { RemoteJobStartPayload } from "../daemon/runner-hub";
import { ACPRuntime } from "../runtimes/acp";
import { runGit } from "../runtimes/remote";
import { DockerSandboxRuntime } from "../runtimes/sandbox";
import type {
	AcpPresetName,
	RuntimePermissionRequest,
	WorkerRuntime,
} from "../runtimes/types";
import { checkOllamaReachable, detectInstalledAcpClis } from "./doctor";

export interface RunnerClientOptions {
	connectUrl: string;
	token: string;
	runnerId?: string;
	name?: string;
	tags?: string[];
	maxConcurrency?: number;
	workDir?: string;
	reconnectBaseMs?: number;
}

interface PendingPermission {
	resolve: (decision: { decision: "allow" | "deny" | "needs_human"; optionId?: string }) => void;
}

export class RunnerClient {
	private options: RunnerClientOptions;
	private runnerId: string;
	private ws: WebSocket | null = null;
	private stopped = false;
	private reconnectAttempt = 0;
	private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
	private activeJobs = new Map<string, AbortController>();
	private pendingPermissions = new Map<string, PendingPermission>();

	constructor(options: RunnerClientOptions) {
		this.options = options;
		this.runnerId = options.runnerId || `runner_${hostname().replace(/[^a-zA-Z0-9_-]/g, "-")}`;
	}

	private buildWsUrl(): string {
		const base = this.options.connectUrl.replace(/\/+$/, "").replace(/^http/, "ws");
		const endpoint = base.endsWith("/ws/runner") ? base : `${base}/ws/runner`;
		const sep = endpoint.includes("?") ? "&" : "?";
		return `${endpoint}${sep}token=${encodeURIComponent(this.options.token)}`;
	}

	private send(payload: Record<string, unknown>): void {
		if (this.ws && this.ws.readyState === WebSocket.OPEN) {
			this.ws.send(JSON.stringify(payload));
		}
	}

	public start(): void {
		this.stopped = false;
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
		if (this.ws) {
			const prev = this.ws;
			this.ws = null;
			try {
				prev.close(1000, "Restarting runner connection");
			} catch {
				// ignore
			}
		}
		this.connect();
	}

	private cancelInFlightWork(): void {
		for (const pending of this.pendingPermissions.values()) {
			pending.resolve({ decision: "deny" });
		}
		this.pendingPermissions.clear();
		for (const ac of this.activeJobs.values()) {
			ac.abort();
		}
		this.activeJobs.clear();
	}

	public stop(): void {
		this.stopped = true;
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
		if (this.heartbeatTimer) {
			clearInterval(this.heartbeatTimer);
			this.heartbeatTimer = null;
		}
		this.cancelInFlightWork();
		if (this.ws) {
			const prev = this.ws;
			this.ws = null;
			try {
				prev.close(1000, "Runner stopped");
			} catch {
				// ignore
			}
		}
	}

	private connect(): void {
		if (this.stopped) return;
		const url = this.buildWsUrl();
		logger.info(`[RunnerClient] Connecting to ${this.options.connectUrl}...`);

		const ws = new WebSocket(url);
		this.ws = ws;

		ws.addEventListener("open", () => {
			if (this.ws !== ws || this.stopped) return;
			this.reconnectAttempt = 0;
			void this.sendHello(ws).catch((err) => {
				logger.warn(`[RunnerClient] sendHello failed: ${String(err)}`);
			});
			this.startHeartbeat();
		});

		ws.addEventListener("message", (event) => {
			if (this.ws !== ws || this.stopped) return;
			this.handleMessage(String(event.data));
		});

		ws.addEventListener("close", (event) => {
			if (this.ws !== ws) return;
			this.ws = null;
			if (this.heartbeatTimer) {
				clearInterval(this.heartbeatTimer);
				this.heartbeatTimer = null;
			}
			// Daemon already failed jobs on disconnect; cancel local jobs & unblock pending permissions
			this.cancelInFlightWork();
			if (this.stopped) return;
			if (event.code === 4001) {
				logger.error("[RunnerClient] Runner token was revoked by daemon. Exiting.");
				this.stop();
				return;
			}
			const baseMs = this.options.reconnectBaseMs ?? 1000;
			const delay = Math.min(30_000, baseMs * 2 ** Math.min(this.reconnectAttempt, 5));
			this.reconnectAttempt += 1;
			logger.warn(`[RunnerClient] Disconnected (code=${event.code}). Reconnecting in ${delay}ms...`);
			if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
			this.reconnectTimer = setTimeout(() => {
				this.reconnectTimer = null;
				this.connect();
			}, delay);
		});

		ws.addEventListener("error", (err) => {
			if (this.ws !== ws) return;
			logger.warn(`[RunnerClient] WebSocket error: ${String(err)}`);
		});
	}

	private async sendHello(expectedWs: WebSocket): Promise<void> {
		const acpAgents = detectInstalledAcpClis();
		const ollama = acpAgents.includes("ollama")
			? await checkOllamaReachable()
			: { reachable: false, models: [] };
		if (this.ws !== expectedWs || this.stopped) return;

		this.send({
			type: "runner:hello",
			runnerId: this.runnerId,
			name: this.options.name || hostname(),
			hostname: hostname(),
			os: platform(),
			arch: arch(),
			tags: this.options.tags || [platform(), arch()],
			maxConcurrency: this.options.maxConcurrency ?? 2,
			acpAgents,
			ollamaModels: ollama.models,
		});
	}

	private startHeartbeat(): void {
		if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
		this.heartbeatTimer = setInterval(() => {
			this.send({
				type: "runner:heartbeat",
				runnerId: this.runnerId,
				activeJobs: this.activeJobs.size,
				loadAvg: loadavg(),
				freeMemMb: Math.round(freemem() / (1024 * 1024)),
			});
		}, 15_000);
	}

	private handleMessage(raw: string): void {
		let msg: Record<string, unknown>;
		try {
			msg = JSON.parse(raw) as Record<string, unknown>;
		} catch {
			return;
		}
		const type = typeof msg.type === "string" ? msg.type : "";
		if (type === "runner:welcome") {
			logger.info(`[RunnerClient] Connected and accepted as "${this.options.name || this.runnerId}"`);
		} else if (type === "job:start") {
			void this.executeJob(msg as unknown as RemoteJobStartPayload);
		} else if (type === "job:cancel") {
			const jobId = typeof msg.jobId === "string" ? msg.jobId : "";
			this.activeJobs.get(jobId)?.abort();
		} else if (type === "job:permission_response") {
			const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
			const pending = this.pendingPermissions.get(requestId);
			if (pending && msg.decision && typeof msg.decision === "object") {
				this.pendingPermissions.delete(requestId);
				pending.resolve(
					msg.decision as { decision: "allow" | "deny" | "needs_human"; optionId?: string },
				);
			}
		}
	}

	private buildRuntime(agentConfig?: Record<string, unknown>): WorkerRuntime {
		const runtimeKind = String(agentConfig?.runtime || "acp");
		const preset = agentConfig?.acpPreset as AcpPresetName | undefined;
		const command = typeof agentConfig?.acpCommand === "string" ? agentConfig.acpCommand : undefined;
		const args = Array.isArray(agentConfig?.acpArgs) ? agentConfig.acpArgs.map(String) : undefined;
		const env =
			agentConfig?.acpEnv && typeof agentConfig.acpEnv === "object"
				? (agentConfig.acpEnv as Record<string, string>)
				: undefined;

		if (runtimeKind === "docker-sandbox") {
			return new DockerSandboxRuntime({ preset, command, args });
		}
		return new ACPRuntime({ preset, command, args, env });
	}

	private async executeJob(payload: RemoteJobStartPayload): Promise<void> {
		const { jobId, pearl, role, prompt, systemInstructions, agentConfig, baseSha } = payload;
		const ac = new AbortController();
		this.activeJobs.set(jobId, ac);

		const rootDir = join(this.options.workDir || join(tmpdir(), "citadel-runner-jobs"), jobId);
		const baseBundlePath = join(rootDir, "base.bundle");
		const repoDir = join(rootDir, "repo");
		const deltaBundlePath = join(rootDir, "delta.bundle");

		try {
			mkdirSync(rootDir, { recursive: true });

			// 1. Download base bundle
			const bundleRes = await fetch(payload.bundleUrl, {
				headers: { Authorization: `Bearer ${this.options.token}` },
				signal: ac.signal,
			});
			if (!bundleRes.ok) {
				throw new Error(`Failed to download base bundle (${bundleRes.status})`);
			}
			writeFileSync(baseBundlePath, new Uint8Array(await bundleRes.arrayBuffer()));

			// 2. Clone bundle into temp workspace
			const cloneRes = runGit(rootDir, ["clone", baseBundlePath, repoDir]);
			if (!cloneRes.ok) {
				throw new Error(`Failed to clone base bundle: ${cloneRes.stderr}`);
			}

			// 3. Execute agent locally with Citadel MCP injected
			const runtime = this.buildRuntime(agentConfig);
			const model = typeof agentConfig?.model === "string" ? agentConfig.model : undefined;
			const effort = agentConfig?.effort as "low" | "medium" | "high" | "xhigh" | undefined;

			const result = await runtime.execute(
				{
					pearl,
					role,
					prompt,
					systemInstructions,
					workspacePath: repoDir,
					model,
					effort,
					mcpServers: [
						{
							name: "citadel",
							url: payload.mcpUrl,
							headers: { Authorization: `Bearer ${this.options.token}` },
						},
					],
					onUpdate: (update) => {
						this.send({ type: "job:update", jobId, pearlId: pearl.id, update });
					},
					onPermissionRequest: (request: RuntimePermissionRequest) => {
						const requestId = `perm_${randomUUID().slice(0, 8)}`;
						return new Promise((resolve) => {
							this.pendingPermissions.set(requestId, { resolve });
							this.send({ type: "job:permission_request", jobId, requestId, request });
						});
					},
				},
				ac.signal,
			);

			if (result.status !== "completed") {
				this.send({
					type: "job:result",
					jobId,
					status: ac.signal.aborted ? "cancelled" : "failed",
					hasBundle: false,
					output: result.output,
					error: result.error,
				});
				return;
			}

			// 4. Create & upload delta bundle if new commits were created
			const headRes = runGit(repoDir, ["rev-parse", "HEAD"]);
			const headSha = headRes.ok ? headRes.stdout : baseSha;
			let hasBundle = false;

			if (headSha && headSha !== baseSha) {
				const deltaRes = runGit(repoDir, ["bundle", "create", deltaBundlePath, `${baseSha}..HEAD`]);
				if (!deltaRes.ok) {
					throw new Error(`Failed to create delta bundle: ${deltaRes.stderr}`);
				}
				const uploadRes = await fetch(payload.uploadUrl, {
					method: "POST",
					headers: {
						Authorization: `Bearer ${this.options.token}`,
						"content-type": "application/octet-stream",
					},
					body: Bun.file(deltaBundlePath),
				});
				if (!uploadRes.ok) {
					throw new Error(`Failed to upload delta bundle (${uploadRes.status})`);
				}
				hasBundle = true;
			}

			this.send({
				type: "job:result",
				jobId,
				status: "completed",
				hasBundle,
				headSha,
				output: result.output,
			});
		} catch (err) {
			this.send({
				type: "job:result",
				jobId,
				status: ac.signal.aborted ? "cancelled" : "failed",
				hasBundle: false,
				error: err instanceof Error ? err.message : String(err),
			});
		} finally {
			this.activeJobs.delete(jobId);
			if (existsSync(rootDir)) {
				rmSync(rootDir, { recursive: true, force: true });
			}
		}
	}
}
