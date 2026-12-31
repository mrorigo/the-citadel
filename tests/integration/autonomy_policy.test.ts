import { describe, expect, test } from "bun:test";
import { ConfigSchema } from "../../src/config/schema";
import { evaluateAutonomyPolicy, evaluatePermissionPolicy } from "../../src/core/autonomy";
import type { PearlsClient } from "../../src/core/pearls";
import {
	DockerSandboxRuntime,
	RuntimeRegistry,
	buildDockerSandboxArgs,
} from "../../src/runtimes";

describe("Autonomy Policy & DockerSandboxRuntime", () => {
	test("blocks auto-merge on protected paths and allows auto-merge on safe paths", () => {
		const policy = {
			lightsOut: true,
			autoMerge: true,
			requireHumanApprovalOn: ["**/auth/**", "**/billing/**"],
		};

		const protectedEval = evaluateAutonomyPolicy(["src/auth/jwt.ts", "README.md"], policy, true);
		expect(protectedEval.requiresHumanApproval).toBe(true);
		expect(protectedEval.canAutoMerge).toBe(false);
		expect(protectedEval.matchedFiles).toEqual(["src/auth/jwt.ts"]);

		const safeEval = evaluateAutonomyPolicy(["docs/guide.md", "src/utils/format.ts"], policy, true);
		expect(safeEval.requiresHumanApproval).toBe(false);
		expect(safeEval.canAutoMerge).toBe(true);

		const failingCiEval = evaluateAutonomyPolicy(["docs/guide.md"], policy, false);
		expect(failingCiEval.canAutoMerge).toBe(false);
	});

	test("evaluatePermissionPolicy escalates protected ACP tool paths to needs_human", () => {
		const resProtected = evaluatePermissionPolicy(
			{
				sessionId: "s1",
				paths: ["src/billing/stripe.ts"],
				options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
			},
			{ requireHumanApprovalOn: ["**/billing/**"] },
		);
		expect(resProtected.decision).toBe("needs_human");

		const resSafe = evaluatePermissionPolicy(
			{
				sessionId: "s1",
				paths: ["src/ui/button.tsx"],
				options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
			},
			{ requireHumanApprovalOn: ["**/billing/**"] },
		);
		expect(resSafe.decision).toBe("allow");
	});

	test("builds isolated docker sandbox args and auto-selects DockerSandboxRuntime in lightsOut mode", () => {
		const args = buildDockerSandboxArgs("/tmp/wt-auth", {
			image: "citadel-sandbox:test",
			preset: "gemini",
			network: "none",
		});
		expect(args).toContain("/tmp/wt-auth:/workspace");
		expect(args).toContain("citadel-sandbox:test");
		expect(args).toContain("gemini");
		expect(args).toContain("--acp");
		expect(args).toContain("none");

		const config = ConfigSchema.parse({
			providers: { ollama: { baseURL: "http://localhost:11434/v1", apiKey: "ollama" } },
			agents: {
				worker: { provider: "ollama", model: "test", runtime: "acp", acpPreset: "claude-code" },
				gatekeeper: { provider: "ollama", model: "test" },
			},
			worker: { min_workers: 0, max_workers: 1 },
			gatekeeper: { min_workers: 0, max_workers: 1 },
			pearls: { path: ".pearls", binary: "prl", autoSync: false },
			autonomy: {
				lightsOut: true,
				defaultSandboxForLightsOut: true,
			},
		});

		const registry = new RuntimeRegistry();
		const runtime = registry.resolve("worker", config, {} as PearlsClient);
		expect(runtime).toBeInstanceOf(DockerSandboxRuntime);
	});
});
