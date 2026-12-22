import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pearl } from "../../src/core/pearls";
import { RunnerHub, type RunnerSocket } from "../../src/daemon/runner-hub";
import { RemoteWorkerRuntime } from "../../src/runtimes/remote";

function git(cwd: string, args: string[]): string {
	const res = spawnSync("git", args, { cwd, encoding: "utf-8" });
	if (res.status !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
	}
	return (res.stdout || "").trim();
}

const dummyPearl: Pearl = {
	id: "prl-rem01",
	title: "Remote bundle round-trip",
	description: "Create a file remotely and sync it back",
	status: "in_progress",
	priority: 1,
	labels: [],
	created_at: new Date().toISOString(),
	updated_at: new Date().toISOString(),
};

describe("RemoteWorkerRuntime (real Git bundle round-trip)", () => {
	let tempDir: string;
	let localRepo: string;
	let remoteWorkDir: string;
	let hub: RunnerHub;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "citadel-remote-rt-"));
		localRepo = join(tempDir, "local-repo");
		remoteWorkDir = join(tempDir, "remote-clone");
		hub = new RunnerHub({ tokenStorePath: join(tempDir, "runners.json") });

		// Initialize a real local git repository with 1 commit
		spawnSync("mkdir", ["-p", localRepo]);
		git(localRepo, ["init", "-b", "main"]);
		git(localRepo, ["config", "user.email", "test@citadel.local"]);
		git(localRepo, ["config", "user.name", "Citadel Test"]);
		writeFileSync(join(localRepo, "README.md"), "# Initial\n", "utf-8");
		git(localRepo, ["add", "."]);
		git(localRepo, ["commit", "-m", "chore: initial commit"]);
	});

	afterEach(() => {
		hub.stop();
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("returns a clean failure when no matching remote runner is connected", async () => {
		const runtime = new RemoteWorkerRuntime({
			runnerHub: hub,
			getDaemonUrl: () => "http://127.0.0.1:4141",
			runnerTags: ["gpu"],
		});

		const result = await runtime.execute({
			pearl: dummyPearl,
			role: "worker",
			prompt: "Do work",
			workspacePath: localRepo,
		});

		expect(result.status).toBe("failed");
		expect(result.error).toContain("No connected remote runner available");
		expect(result.error).toContain("gpu");
	});

	it("ships base bundle, executes remotely, and fast-forwards local repo from delta bundle", async () => {
		const token = hub.createToken("mac-mini");
		const updates: string[] = [];

		// Simulated remote runner socket that unpacks the base bundle, commits a file, and produces a delta bundle
		const mockSocket: RunnerSocket = {
			send(raw: string) {
				const msg = JSON.parse(raw) as Record<string, unknown>;
				if (msg.type !== "job:start") return;

				const jobId = String(msg.jobId);
				const baseSha = String(msg.baseSha);
				const baseBundlePath = hub.getBaseBundlePath(jobId)!;

				// 1. Remote runner clones from base bundle
				git(tempDir, ["clone", baseBundlePath, remoteWorkDir]);
				git(remoteWorkDir, ["config", "user.email", "runner@citadel.local"]);
				git(remoteWorkDir, ["config", "user.name", "Remote Runner"]);

				// 2. Remote runner streams an activity update
				hub.handleSocketMessage(
					mockSocket,
					JSON.stringify({
						type: "job:update",
						jobId,
						update: { kind: "text", content: "Created feature.ts remotely" },
					}),
				);

				// 3. Remote runner writes a file and commits it
				writeFileSync(join(remoteWorkDir, "feature.ts"), "export const remote = true;\n", "utf-8");
				git(remoteWorkDir, ["add", "feature.ts"]);
				git(remoteWorkDir, ["commit", "-m", "feat: add feature.ts from remote runner"]);
				const headSha = git(remoteWorkDir, ["rev-parse", "HEAD"]);

				// 4. Remote runner creates delta bundle and uploads it
				const deltaPath = join(tempDir, `${jobId}-delta.bundle`);
				git(remoteWorkDir, ["bundle", "create", deltaPath, `${baseSha}..HEAD`]);
				hub.setDeltaBundlePath(jobId, deltaPath);

				// 5. Remote runner reports completion
				hub.handleSocketMessage(
					mockSocket,
					JSON.stringify({
						type: "job:result",
						jobId,
						status: "completed",
						hasBundle: true,
						headSha,
						output: "Remote work done",
					}),
				);
			},
			close() {},
		};

		hub.handleSocketOpen(mockSocket, hub.verifyToken(token.token)!);
		hub.handleSocketMessage(
			mockSocket,
			JSON.stringify({
				type: "runner:hello",
				runnerId: "runner-mac",
				name: "Mac Mini",
				os: "darwin",
				arch: "arm64",
				tags: ["macos"],
				maxConcurrency: 2,
			}),
		);

		const runtime = new RemoteWorkerRuntime({
			runnerHub: hub,
			getDaemonUrl: () => "http://127.0.0.1:4141",
			remoteRuntime: "acp",
			runnerTags: ["macos"],
		});

		const result = await runtime.execute({
			pearl: dummyPearl,
			role: "worker",
			prompt: "Add feature.ts",
			workspacePath: localRepo,
			onUpdate: (u) => {
				if (u.content) updates.push(u.content);
			},
		});

		expect(result.status).toBe("completed");
		expect(result.output).toBe("Remote work done");
		expect(updates).toEqual(["Created feature.ts remotely"]);

		// Verify the remote commit landed cleanly in localRepo
		expect(readFileSync(join(localRepo, "feature.ts"), "utf-8")).toBe(
			"export const remote = true;\n",
		);
		expect(git(localRepo, ["log", "-1", "--pretty=%s"])).toBe(
			"feat: add feature.ts from remote runner",
		);
	});
});
