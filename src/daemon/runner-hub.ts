import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentRole } from "../config/schema";
import { logger } from "../core/logger";
import type { Pearl } from "../core/pearls";
import type { RuntimePermissionRequest, RuntimeUpdateEvent } from "../runtimes/types";

export interface RunnerTokenRecord {
	id: string;
	name?: string;
	tokenHash: string;
	createdAt: string;
}

export interface RunnerInfo {
	runnerId: string;
	tokenId: string;
	name: string;
	hostname: string;
	os: string;
	arch: string;
	tags: string[];
	maxConcurrency: number;
	activeJobs: number;
	acpAgents: string[];
	ollamaModels: string[];
	connectedAt: string;
	lastHeartbeat: string;
	loadAvg?: number[];
	freeMemMb?: number;
}

export interface RunnerSocket {
	send(data: string): unknown;
	close(code?: number, reason?: string): unknown;
}

export interface RemoteJobStartPayload {
	jobId: string;
	pearl: Pearl;
	role: AgentRole;
	prompt: string;
	systemInstructions?: string;
	agentConfig?: Record<string, unknown>;
	baseSha: string;
	bundleUrl: string;
	uploadUrl: string;
	mcpUrl: string;
	mcpToken?: string;
}

export interface RemoteJobResult {
	jobId: string;
	status: "completed" | "failed" | "cancelled";
	output?: unknown;
	hasBundle: boolean;
	headSha?: string;
	error?: string;
}

export interface RunnerHubEvent {
	type: "runner:connected" | "runner:disconnected" | "runner:updated";
	runner?: RunnerInfo;
	runnerId?: string;
	timestamp: string;
}

export interface RunnerHubOptions {
	tokenStorePath?: string;
	heartbeatTimeoutMs?: number;
	onEvent?: (event: RunnerHubEvent) => void;
}

interface ConnectedRunner {
	ws: RunnerSocket;
	info: RunnerInfo;
	lastHeartbeatMs: number;
}

interface ActiveJob {
	jobId: string;
	runnerId: string;
	baseBundlePath?: string;
	deltaBundlePath?: string;
	onUpdate?: (event: RuntimeUpdateEvent) => void;
	onPermissionRequest?: (
		req: RuntimePermissionRequest,
	) => Promise<{ decision: "allow" | "deny" | "needs_human"; optionId?: string }>;
	resolve: (result: RemoteJobResult) => void;
	reject: (err: Error) => void;
}

function hashToken(raw: string): string {
	return createHash("sha256").update(raw).digest("hex");
}

export class RunnerHub {
	private tokenStorePath: string;
	private heartbeatTimeoutMs: number;
	private onEvent?: (event: RunnerHubEvent) => void;

	private runners = new Map<string, ConnectedRunner>();
	private socketToRunnerId = new Map<RunnerSocket, string>();
	private socketToToken = new Map<RunnerSocket, RunnerTokenRecord>();
	private activeJobs = new Map<string, ActiveJob>();
	private jobBundles = new Map<string, { baseBundlePath?: string; deltaBundlePath?: string }>();
	private sweepTimer: ReturnType<typeof setInterval> | null = null;

	constructor(options: RunnerHubOptions = {}) {
		this.tokenStorePath = options.tokenStorePath || join(homedir(), ".citadel", "runners.json");
		this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 45_000;
		this.onEvent = options.onEvent;
	}

	private readTokens(): RunnerTokenRecord[] {
		if (!existsSync(this.tokenStorePath)) return [];
		try {
			const parsed = JSON.parse(readFileSync(this.tokenStorePath, "utf-8"));
			return Array.isArray(parsed?.tokens) ? (parsed.tokens as RunnerTokenRecord[]) : [];
		} catch {
			return [];
		}
	}

	private writeTokens(tokens: RunnerTokenRecord[]): void {
		mkdirSync(dirname(this.tokenStorePath), { recursive: true });
		writeFileSync(this.tokenStorePath, `${JSON.stringify({ tokens }, null, 2)}\n`, "utf-8");
	}

	private emit(event: RunnerHubEvent): void {
		this.onEvent?.(event);
	}

	public createToken(name?: string): { id: string; token: string; name?: string; createdAt: string } {
		const id = `rnr_${randomBytes(6).toString("hex")}`;
		const token = `ctd_rnr_${randomBytes(24).toString("hex")}`;
		const createdAt = new Date().toISOString();
		const tokens = this.readTokens();
		tokens.push({
			id,
			name: name?.trim() || undefined,
			tokenHash: hashToken(token),
			createdAt,
		});
		this.writeTokens(tokens);
		return { id, token, name: name?.trim() || undefined, createdAt };
	}

	public verifyToken(rawToken: string): RunnerTokenRecord | null {
		if (!rawToken) return null;
		const digest = hashToken(rawToken);
		return this.readTokens().find((t) => t.tokenHash === digest) ?? null;
	}

	public listTokens(): Array<{ id: string; name?: string; createdAt: string }> {
		return this.readTokens().map(({ id, name, createdAt }) => ({ id, name, createdAt }));
	}

	public listRunners(): RunnerInfo[] {
		return Array.from(this.runners.values()).map((r) => ({ ...r.info }));
	}

	public getRunner(runnerId: string): RunnerInfo | undefined {
		const r = this.runners.get(runnerId);
		return r ? { ...r.info } : undefined;
	}

	public revokeRunner(idOrTokenId: string): boolean {
		let changed = false;

		// Disconnect any live runner matching runnerId or tokenId
		for (const [runnerId, conn] of this.runners.entries()) {
			if (runnerId === idOrTokenId || conn.info.tokenId === idOrTokenId) {
				try {
					conn.ws.close(4001, "Runner revoked");
				} catch {
					// ignore
				}
				this.handleSocketClose(conn.ws);
				changed = true;
			}
		}

		// Remove matching token from store
		const tokens = this.readTokens();
		const filtered = tokens.filter((t) => t.id !== idOrTokenId);
		if (filtered.length !== tokens.length) {
			this.writeTokens(filtered);
			changed = true;
		}
		return changed;
	}

	public handleSocketOpen(ws: RunnerSocket, tokenRecord: RunnerTokenRecord): void {
		this.socketToToken.set(ws, tokenRecord);
	}

	public handleSocketMessage(ws: RunnerSocket, raw: string): void {
		let msg: Record<string, unknown>;
		try {
			msg = JSON.parse(raw) as Record<string, unknown>;
		} catch {
			return;
		}
		const type = typeof msg.type === "string" ? msg.type : "";
		if (type === "runner:hello") {
			this.handleHello(ws, msg);
		} else if (type === "runner:heartbeat") {
			this.handleHeartbeat(ws, msg);
		} else if (type === "job:update") {
			this.handleJobUpdate(ws, msg);
		} else if (type === "job:permission_request") {
			void this.handlePermissionRequest(ws, msg);
		} else if (type === "job:result") {
			this.handleJobResult(ws, msg);
		}
	}

	private handleHello(ws: RunnerSocket, msg: Record<string, unknown>): void {
		const tokenRecord = this.socketToToken.get(ws);
		if (!tokenRecord) return;

		const runnerId =
			typeof msg.runnerId === "string" && msg.runnerId.trim()
				? msg.runnerId.trim()
				: tokenRecord.id;
		const nowIso = new Date().toISOString();
		const tags = Array.isArray(msg.tags)
			? msg.tags.map((t) => String(t).trim().toLowerCase()).filter(Boolean)
			: [];
		const info: RunnerInfo = {
			runnerId,
			tokenId: tokenRecord.id,
			name:
				(typeof msg.name === "string" && msg.name.trim()) ||
				tokenRecord.name ||
				(typeof msg.hostname === "string" && msg.hostname) ||
				runnerId,
			hostname: typeof msg.hostname === "string" ? msg.hostname : "unknown",
			os: typeof msg.os === "string" ? msg.os : "unknown",
			arch: typeof msg.arch === "string" ? msg.arch : "unknown",
			tags,
			maxConcurrency:
				typeof msg.maxConcurrency === "number" && msg.maxConcurrency > 0
					? Math.floor(msg.maxConcurrency)
					: 1,
			activeJobs: 0,
			acpAgents: Array.isArray(msg.acpAgents) ? msg.acpAgents.map(String) : [],
			ollamaModels: Array.isArray(msg.ollamaModels) ? msg.ollamaModels.map(String) : [],
			connectedAt: nowIso,
			lastHeartbeat: nowIso,
		};

		// Replace any stale connection with the same runnerId — fail its in-flight jobs FIRST
		const existing = this.runners.get(runnerId);
		if (existing && existing.ws !== ws) {
			this.failJobsForRunner(runnerId, `Remote runner "${runnerId}" superseded by a new connection`);
			this.socketToRunnerId.delete(existing.ws);
			this.socketToToken.delete(existing.ws);
			try {
				existing.ws.close(4002, "Superseded by new connection");
			} catch {
				// ignore
			}
		}

		this.runners.set(runnerId, { ws, info, lastHeartbeatMs: Date.now() });
		this.socketToRunnerId.set(ws, runnerId);

		ws.send(JSON.stringify({ type: "runner:welcome", runnerId, accepted: true }));
		this.emit({ type: "runner:connected", runner: { ...info }, timestamp: nowIso });
		logger.info(`[RunnerHub] Runner connected: ${info.name} (${runnerId}) [${info.os}/${info.arch}]`);
	}

	private handleHeartbeat(ws: RunnerSocket, msg: Record<string, unknown>): void {
		const runnerId = this.socketToRunnerId.get(ws);
		if (!runnerId) return;
		const conn = this.runners.get(runnerId);
		if (!conn) return;

		conn.lastHeartbeatMs = Date.now();
		conn.info.lastHeartbeat = new Date().toISOString();
		// Keep hub authoritative for activeJobs to prevent heartbeat races from over-dispatching
		let hubActiveCount = 0;
		for (const job of this.activeJobs.values()) {
			if (job.runnerId === runnerId) hubActiveCount++;
		}
		if (typeof msg.activeJobs === "number") {
			conn.info.activeJobs = Math.max(hubActiveCount, Math.max(0, Math.floor(msg.activeJobs)));
		} else {
			conn.info.activeJobs = hubActiveCount;
		}
		if (Array.isArray(msg.loadAvg)) {
			conn.info.loadAvg = msg.loadAvg.map(Number);
		}
		if (typeof msg.freeMemMb === "number") {
			conn.info.freeMemMb = msg.freeMemMb;
		}
		this.emit({
			type: "runner:updated",
			runner: { ...conn.info },
			timestamp: conn.info.lastHeartbeat,
		});
	}

	private handleJobUpdate(ws: RunnerSocket, msg: Record<string, unknown>): void {
		const senderRunnerId = this.socketToRunnerId.get(ws);
		const jobId = typeof msg.jobId === "string" ? msg.jobId : "";
		const job = this.activeJobs.get(jobId);
		if (!job || !senderRunnerId || job.runnerId !== senderRunnerId) return;
		if (!msg.update || typeof msg.update !== "object") return;
		job.onUpdate?.(msg.update as RuntimeUpdateEvent);
	}

	private async handlePermissionRequest(ws: RunnerSocket, msg: Record<string, unknown>): Promise<void> {
		const senderRunnerId = this.socketToRunnerId.get(ws);
		const jobId = typeof msg.jobId === "string" ? msg.jobId : "";
		const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
		const job = this.activeJobs.get(jobId);
		if (!job || !senderRunnerId || job.runnerId !== senderRunnerId) return;
		if (!requestId || !msg.request || typeof msg.request !== "object") return;

		let decision: { decision: "allow" | "deny" | "needs_human"; optionId?: string } = {
			decision: "deny",
		};
		if (job.onPermissionRequest) {
			try {
				decision = await job.onPermissionRequest(msg.request as RuntimePermissionRequest);
			} catch (err) {
				logger.warn(`[RunnerHub] Permission handler failed for job ${jobId}: ${String(err)}`);
			}
		}
		if (!this.activeJobs.has(jobId) || this.socketToRunnerId.get(ws) !== senderRunnerId) {
			return;
		}
		try {
			ws.send(JSON.stringify({ type: "job:permission_response", jobId, requestId, decision }));
		} catch {
			// ignore if socket closed
		}
	}

	private handleJobResult(ws: RunnerSocket, msg: Record<string, unknown>): void {
		const senderRunnerId = this.socketToRunnerId.get(ws);
		const jobId = typeof msg.jobId === "string" ? msg.jobId : "";
		const job = this.activeJobs.get(jobId);
		if (!job || !senderRunnerId || job.runnerId !== senderRunnerId) return;

		this.activeJobs.delete(jobId);
		const conn = this.runners.get(job.runnerId);
		if (conn) {
			conn.info.activeJobs = Math.max(0, conn.info.activeJobs - 1);
			this.emit({
				type: "runner:updated",
				runner: { ...conn.info },
				timestamp: new Date().toISOString(),
			});
		}

		const status =
			msg.status === "completed" || msg.status === "cancelled" ? msg.status : "failed";
		job.resolve({
			jobId,
			status,
			output: msg.output,
			hasBundle: Boolean(msg.hasBundle),
			headSha: typeof msg.headSha === "string" ? msg.headSha : undefined,
			error: typeof msg.error === "string" ? msg.error : undefined,
		});
	}

	private failJobsForRunner(runnerId: string, reason: string): void {
		for (const [jobId, job] of this.activeJobs.entries()) {
			if (job.runnerId === runnerId) {
				this.activeJobs.delete(jobId);
				job.reject(new Error(`${reason} (job ${jobId})`));
			}
		}
	}

	public handleSocketClose(ws: RunnerSocket): void {
		this.socketToToken.delete(ws);
		const runnerId = this.socketToRunnerId.get(ws);
		if (!runnerId) return;
		this.socketToRunnerId.delete(ws);

		const existing = this.runners.get(runnerId);
		if (existing && existing.ws === ws) {
			this.runners.delete(runnerId);
			this.emit({
				type: "runner:disconnected",
				runnerId,
				timestamp: new Date().toISOString(),
			});
			logger.info(`[RunnerHub] Runner disconnected: ${existing.info.name} (${runnerId})`);
		}

		// Fail any in-flight jobs assigned to this runner
		this.failJobsForRunner(runnerId, `Remote runner "${runnerId}" disconnected while running`);
	}

	public selectRunner(options?: { tags?: string[]; runnerId?: string }): RunnerInfo | null {
		const requiredTags = (options?.tags || [])
			.map((t) => t.trim().toLowerCase())
			.filter(Boolean);

		const candidates: RunnerInfo[] = [];
		for (const { info } of this.runners.values()) {
			if (info.activeJobs >= info.maxConcurrency) continue;
			if (options?.runnerId && info.runnerId !== options.runnerId) continue;
			if (requiredTags.length > 0 && !requiredTags.every((t) => info.tags.includes(t))) continue;
			candidates.push(info);
		}

		if (candidates.length === 0) return null;
		candidates.sort(
			(a, b) => a.activeJobs / a.maxConcurrency - b.activeJobs / b.maxConcurrency,
		);
		const best = candidates[0];
		return best ? { ...best } : null;
	}

	public dispatchJob(
		runnerId: string,
		payload: RemoteJobStartPayload,
		callbacks?: {
			onUpdate?: (event: RuntimeUpdateEvent) => void;
			onPermissionRequest?: (
				req: RuntimePermissionRequest,
			) => Promise<{ decision: "allow" | "deny" | "needs_human"; optionId?: string }>;
		},
		signal?: AbortSignal,
	): Promise<RemoteJobResult> {
		const conn = this.runners.get(runnerId);
		if (!conn) {
			return Promise.reject(new Error(`Remote runner not connected: ${runnerId}`));
		}

		return new Promise<RemoteJobResult>((resolve, reject) => {
			const onAbort = () => {
				try {
					conn.ws.send(JSON.stringify({ type: "job:cancel", jobId: payload.jobId }));
				} catch {
					// ignore
				}
			};
			if (signal) {
				if (signal.aborted) {
					reject(new Error("Job aborted before dispatch"));
					return;
				}
				signal.addEventListener("abort", onAbort, { once: true });
			}

			this.activeJobs.set(payload.jobId, {
				jobId: payload.jobId,
				runnerId,
				onUpdate: callbacks?.onUpdate,
				onPermissionRequest: callbacks?.onPermissionRequest,
				resolve: (res) => {
					signal?.removeEventListener("abort", onAbort);
					resolve(res);
				},
				reject: (err) => {
					signal?.removeEventListener("abort", onAbort);
					reject(err);
				},
			});

			conn.info.activeJobs += 1;
			this.emit({
				type: "runner:updated",
				runner: { ...conn.info },
				timestamp: new Date().toISOString(),
			});

			try {
				conn.ws.send(JSON.stringify({ type: "job:start", ...payload }));
			} catch (err) {
				this.activeJobs.delete(payload.jobId);
				conn.info.activeJobs = Math.max(0, conn.info.activeJobs - 1);
				signal?.removeEventListener("abort", onAbort);
				reject(err instanceof Error ? err : new Error(String(err)));
			}
		});
	}

	public registerBaseBundle(jobId: string, baseBundlePath: string): void {
		const existing = this.jobBundles.get(jobId) || {};
		existing.baseBundlePath = baseBundlePath;
		this.jobBundles.set(jobId, existing);
	}

	public getBaseBundlePath(jobId: string): string | undefined {
		return this.jobBundles.get(jobId)?.baseBundlePath;
	}

	public setDeltaBundlePath(jobId: string, deltaBundlePath: string): void {
		const existing = this.jobBundles.get(jobId) || {};
		existing.deltaBundlePath = deltaBundlePath;
		this.jobBundles.set(jobId, existing);
	}

	public getDeltaBundlePath(jobId: string): string | undefined {
		return this.jobBundles.get(jobId)?.deltaBundlePath;
	}

	public clearJobBundles(jobId: string): void {
		this.jobBundles.delete(jobId);
	}

	public pruneStaleRunners(now = Date.now()): string[] {
		const pruned: string[] = [];
		for (const [runnerId, conn] of this.runners.entries()) {
			if (now - conn.lastHeartbeatMs > this.heartbeatTimeoutMs) {
				pruned.push(runnerId);
				try {
					conn.ws.close(4003, "Heartbeat timeout");
				} catch {
					// ignore
				}
				this.handleSocketClose(conn.ws);
			}
		}
		return pruned;
	}

	public startHeartbeatSweep(): void {
		if (this.sweepTimer) return;
		this.sweepTimer = setInterval(() => {
			this.pruneStaleRunners();
		}, 15_000);
	}

	public stop(): void {
		if (this.sweepTimer) {
			clearInterval(this.sweepTimer);
			this.sweepTimer = null;
		}
		for (const conn of Array.from(this.runners.values())) {
			try {
				conn.ws.close(1001, "Daemon shutting down");
			} catch {
				// ignore
			}
			this.handleSocketClose(conn.ws);
		}
		this.jobBundles.clear();
	}
}
