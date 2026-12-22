import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunnerHub } from "../runner-hub";

export interface RunnerRouteContext {
	runnerHub: RunnerHub;
	getDaemonUrl: () => string;
	json: (data: unknown, status?: number) => Response;
}

const JOB_ID_REGEX = /^[a-zA-Z0-9_-]+$/;

export function extractBearerOrQueryToken(req: Request, url: URL): string {
	const authHeader = req.headers.get("authorization") || "";
	if (authHeader.startsWith("Bearer ")) {
		return authHeader.slice("Bearer ".length).trim();
	}
	return url.searchParams.get("token") || "";
}

export async function handleRunnerBundleRoutes(
	ctx: RunnerRouteContext,
	req: Request,
	url: URL,
	path: string,
	method: string,
): Promise<Response | null> {
	const bundleMatch = path.match(/^\/api\/runners\/jobs\/([^/]+)\/bundle$/);
	if (!bundleMatch?.[1]) return null;

	const token = extractBearerOrQueryToken(req, url);
	if (!ctx.runnerHub.verifyToken(token)) {
		return ctx.json({ error: "Unauthorized runner token" }, 401);
	}

	const jobId = decodeURIComponent(bundleMatch[1]);
	if (!JOB_ID_REGEX.test(jobId)) {
		return ctx.json({ error: "Invalid jobId" }, 400);
	}

	if (method === "GET") {
		const bundlePath = ctx.runnerHub.getBaseBundlePath(jobId);
		if (!bundlePath || !existsSync(bundlePath)) {
			return ctx.json({ error: `Bundle not found for job: ${jobId}` }, 404);
		}
		return new Response(Bun.file(bundlePath), {
			status: 200,
			headers: { "content-type": "application/octet-stream" },
		});
	}

	if (method === "POST") {
		const bytes = new Uint8Array(await req.arrayBuffer());
		if (bytes.byteLength === 0) {
			return ctx.json({ error: "Empty bundle payload" }, 400);
		}
		const bundleDir = join(tmpdir(), "citadel-runner-bundles");
		await mkdir(bundleDir, { recursive: true });
		const deltaPath = join(bundleDir, `${jobId}-delta.bundle`);
		await writeFile(deltaPath, bytes);
		ctx.runnerHub.setDeltaBundlePath(jobId, deltaPath);
		return ctx.json({ received: true, jobId, bytes: bytes.byteLength }, 200);
	}

	return ctx.json({ error: "Method Not Allowed" }, 405);
}

export async function handleRunnerRoutes(
	ctx: RunnerRouteContext,
	req: Request,
	path: string,
	method: string,
): Promise<Response | null> {
	if (method === "GET" && path === "/api/runners") {
		return ctx.json({
			runners: ctx.runnerHub.listRunners(),
			tokens: ctx.runnerHub.listTokens(),
		});
	}

	if (method === "POST" && path === "/api/runners/token") {
		let body: { name?: string; connectUrl?: string } = {};
		try {
			body = (await req.json()) as { name?: string; connectUrl?: string };
		} catch {
			// Optional JSON body
		}
		const created = ctx.runnerHub.createToken(body.name);
		const baseUrl = (body.connectUrl?.trim() || ctx.getDaemonUrl()).replace(/\/+$/, "");
		const wsUrl = baseUrl.replace(/^http/, "ws");
		const nameArg = created.name ? ` --name ${JSON.stringify(created.name)}` : "";
		const command = `citadel runner --connect ${wsUrl} --token ${created.token}${nameArg}`;
		return ctx.json({ ...created, command }, 201);
	}

	const deleteMatch = path.match(/^\/api\/runners\/([^/]+)$/);
	if (method === "DELETE" && deleteMatch?.[1]) {
		const id = decodeURIComponent(deleteMatch[1]);
		const removed = ctx.runnerHub.revokeRunner(id);
		return ctx.json({ removed, id }, removed ? 200 : 404);
	}

	return null;
}
