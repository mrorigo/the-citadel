import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ConfigSchema } from "../config/schema";

export type CheckStatus = "ok" | "warn" | "fail";

export interface DoctorCheck {
	name: string;
	status: CheckStatus;
	detail: string;
	fix?: string;
}

export interface DoctorReport {
	checks: DoctorCheck[];
	ok: boolean;
}

function hasCommand(cmd: string): boolean {
	return Boolean(Bun.which(cmd));
}

export async function checkOllamaReachable(
	baseUrl = "http://127.0.0.1:11434",
): Promise<{ reachable: boolean; models: string[] }> {
	try {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 1200);
		const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/api/tags`, {
			signal: controller.signal,
		});
		clearTimeout(timer);
		if (!res.ok) return { reachable: false, models: [] };
		const data = (await res.json()) as { models?: Array<{ name?: string }> };
		const models = (data.models || [])
			.map((m) => m.name)
			.filter((n): n is string => Boolean(n));
		return { reachable: true, models };
	} catch {
		return { reachable: false, models: [] };
	}
}

export function detectInstalledAcpClis(): string[] {
	const candidates: Array<{ preset: string; bin: string }> = [
		{ preset: "claude-code", bin: "claude" },
		{ preset: "codex", bin: "codex" },
		{ preset: "opencode", bin: "opencode" },
		{ preset: "gemini", bin: "gemini" },
		{ preset: "ollama", bin: "ollama" },
	];
	return candidates.filter((c) => hasCommand(c.bin)).map((c) => c.preset);
}

export async function detectBestStarterConfig(): Promise<{
	config: Record<string, unknown>;
	summary: string;
}> {
	const installed = detectInstalledAcpClis();
	const ollama = installed.includes("ollama")
		? await checkOllamaReachable()
		: { reachable: false, models: [] };
	const hasAnthropicKey = Boolean(process.env.ANTHROPIC_API_KEY);
	const hasOpenAiKey = Boolean(process.env.OPENAI_API_KEY);

	const pearls = { path: ".pearls", binary: "prl", autoSync: true };

	// Prefer installed ACP coding agent if present
	if (installed.includes("claude-code") || installed.includes("codex") || installed.includes("opencode")) {
		const preset = installed.includes("claude-code")
			? "claude-code"
			: installed.includes("codex")
				? "codex"
				: "opencode";
		const model =
			preset === "claude-code"
				? "claude-sonnet-5-5"
				: preset === "codex"
					? "gpt-6.3-astra"
					: "opencode/big-pickle";
		const provider = preset === "codex" ? "openai" : "anthropic";
		const gkProvider = hasAnthropicKey
			? "anthropic"
			: hasOpenAiKey
				? "openai"
				: ollama.reachable
					? "ollama"
					: provider;
		const gkModel =
			gkProvider === "ollama"
				? ollama.models[0] || "llama3:8b"
				: gkProvider === "openai"
					? "gpt-4o"
					: "claude-sonnet-5-5";

		const providers: Record<string, unknown> = {};
		if (hasAnthropicKey || provider === "anthropic" || gkProvider === "anthropic") {
			providers.anthropic = { apiKey: "${ANTHROPIC_API_KEY}" };
		}
		if (hasOpenAiKey || provider === "openai" || gkProvider === "openai") {
			providers.openai = { apiKey: "${OPENAI_API_KEY}" };
		}
		if (gkProvider === "ollama") {
			providers.ollama = { baseURL: "http://127.0.0.1:11434/v1", apiKey: "ollama" };
		}

		return {
			summary: `ACP (${preset}) worker + ${gkProvider} gatekeeper`,
			config: {
				env: "development",
				providers,
				agents: {
					worker: {
						provider,
						model,
						runtime: "acp",
						acpPreset: preset,
						minWorkers: 1,
						maxWorkers: 3,
						maxRetries: 3,
					},
					gatekeeper: {
						provider: gkProvider,
						model: gkModel,
						runtime: "ai-sdk",
						minWorkers: 1,
						maxWorkers: 1,
					},
					integrator: {
						provider,
						model,
						runtime: "acp",
						acpPreset: preset,
						minWorkers: 0,
						maxWorkers: 1,
						maxRetries: 2,
					},
					architect: {
						provider,
						model,
						kind: "worker",
						readOnly: true,
						runtime: "acp",
						acpPreset: preset,
						minWorkers: 0,
						maxWorkers: 1,
						maxRetries: 2,
					},
				},
				pearls,
			},
		};
	}

	if (hasAnthropicKey) {
		return {
			summary: "Anthropic (ai-sdk)",
			config: {
				env: "development",
				providers: { anthropic: { apiKey: "${ANTHROPIC_API_KEY}" } },
				agents: {
					worker: {
						provider: "anthropic",
						model: "claude-sonnet-5-5",
						runtime: "ai-sdk",
						minWorkers: 1,
						maxWorkers: 3,
						maxRetries: 3,
					},
					gatekeeper: {
						provider: "anthropic",
						model: "claude-sonnet-5-5",
						runtime: "ai-sdk",
						minWorkers: 1,
						maxWorkers: 1,
					},
					integrator: {
						provider: "anthropic",
						model: "claude-sonnet-5-5",
						runtime: "ai-sdk",
						minWorkers: 0,
						maxWorkers: 1,
						maxRetries: 2,
					},
					architect: {
						provider: "anthropic",
						model: "claude-sonnet-5-5",
						kind: "worker",
						readOnly: true,
						runtime: "ai-sdk",
						minWorkers: 0,
						maxWorkers: 1,
						maxRetries: 2,
					},
				},
				pearls,
			},
		};
	}

	if (hasOpenAiKey) {
		return {
			summary: "OpenAI (ai-sdk)",
			config: {
				env: "development",
				providers: { openai: { apiKey: "${OPENAI_API_KEY}" } },
				agents: {
					worker: {
						provider: "openai",
						model: "gpt-4o",
						runtime: "ai-sdk",
						minWorkers: 1,
						maxWorkers: 3,
						maxRetries: 3,
					},
					gatekeeper: {
						provider: "openai",
						model: "gpt-4o",
						runtime: "ai-sdk",
						minWorkers: 1,
						maxWorkers: 1,
					},
					integrator: {
						provider: "openai",
						model: "gpt-4o",
						runtime: "ai-sdk",
						minWorkers: 0,
						maxWorkers: 1,
						maxRetries: 2,
					},
					architect: {
						provider: "openai",
						model: "gpt-4o",
						kind: "worker",
						readOnly: true,
						runtime: "ai-sdk",
						minWorkers: 0,
						maxWorkers: 1,
						maxRetries: 2,
					},
				},
				pearls,
			},
		};
	}

	const ollamaModel = ollama.models[0] || "llama3:8b";
	return {
		summary: ollama.reachable ? `Ollama (${ollamaModel})` : "Ollama default",
		config: {
			env: "development",
			providers: {
				ollama: { baseURL: "http://127.0.0.1:11434/v1", apiKey: "ollama" },
			},
			agents: {
				worker: {
					provider: "ollama",
					model: ollamaModel,
					runtime: "ai-sdk",
					minWorkers: 1,
					maxWorkers: 3,
					maxRetries: 3,
				},
				gatekeeper: {
					provider: "ollama",
					model: ollamaModel,
					runtime: "ai-sdk",
					minWorkers: 1,
					maxWorkers: 1,
				},
				integrator: {
					provider: "ollama",
					model: ollamaModel,
					runtime: "ai-sdk",
					minWorkers: 0,
					maxWorkers: 1,
					maxRetries: 2,
				},
				architect: {
					provider: "ollama",
					model: ollamaModel,
					kind: "worker",
					readOnly: true,
					runtime: "ai-sdk",
					minWorkers: 0,
					maxWorkers: 1,
					maxRetries: 2,
				},
			},
			pearls,
		},
	};
}

export async function runDoctor(cwd: string = process.cwd()): Promise<DoctorReport> {
	const checks: DoctorCheck[] = [];

	// 1. Git binary & repo with >= 1 commit
	if (!hasCommand("git")) {
		checks.push({
			name: "git",
			status: "fail",
			detail: "git not found on PATH",
			fix: "Install Git 2.30+",
		});
	} else {
		const insideRepo = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], {
			cwd,
			encoding: "utf-8",
		});
		if (insideRepo.status !== 0) {
			checks.push({
				name: "git repo",
				status: "fail",
				detail: "Current directory is not a Git repository",
				fix: 'git init -b main && git commit --allow-empty -m "chore: initial commit"',
			});
		} else {
			const hasCommit = spawnSync("git", ["rev-parse", "--verify", "HEAD"], {
				cwd,
				encoding: "utf-8",
			});
			checks.push(
				hasCommit.status === 0
					? { name: "git repo", status: "ok", detail: "Valid Git repository with commits" }
					: {
							name: "git repo",
							status: "fail",
							detail: "Git repository has no commits yet",
							fix: 'git commit --allow-empty -m "chore: initial commit"',
						},
			);
		}
	}

	// 2. Pearls CLI (prl) & .pearls/
	if (!hasCommand("prl")) {
		checks.push({
			name: "pearls (prl)",
			status: "fail",
			detail: "prl binary not found on PATH",
			fix: "cargo install --git https://github.com/mrorigo/pearls",
		});
	} else {
		const pearlsDir = join(cwd, ".pearls");
		checks.push(
			existsSync(pearlsDir)
				? { name: "pearls (prl)", status: "ok", detail: "prl installed and .pearls/ initialized" }
				: {
						name: "pearls (prl)",
						status: "warn",
						detail: "prl installed, but .pearls/ is not initialized here",
						fix: "prl init (or citadel init)",
					},
		);
	}

	// 3. .citadel/config.json
	const configPath = join(cwd, ".citadel", "config.json");
	if (!existsSync(configPath)) {
		checks.push({
			name: "config",
			status: "fail",
			detail: ".citadel/config.json not found",
			fix: "citadel init",
		});
	} else {
		try {
			const rawText = readFileSync(configPath, "utf-8");
			const unresolvedVars = Array.from(rawText.matchAll(/\$\{([A-Z0-9_]+)\}/g))
				.map((m) => m[1])
				.filter((name): name is string => typeof name === "string" && !process.env[name]);
			const parsed = ConfigSchema.safeParse(JSON.parse(rawText));
			if (!parsed.success) {
				checks.push({
					name: "config",
					status: "fail",
					detail: `Invalid .citadel/config.json: ${parsed.error.issues[0]?.message || "schema error"}`,
					fix: "Fix .citadel/config.json against the schema",
				});
			} else if (unresolvedVars.length > 0) {
				checks.push({
					name: "config",
					status: "warn",
					detail: `Valid schema, but unset env vars: ${Array.from(new Set(unresolvedVars)).join(", ")}`,
					fix: `Export ${Array.from(new Set(unresolvedVars)).join(", ")} in your shell`,
				});
			} else {
				const roleCount = Object.keys(parsed.data.agents).length;
				checks.push({
					name: "config",
					status: "ok",
					detail: `.citadel/config.json valid (${roleCount} agent role${roleCount === 1 ? "" : "s"})`,
				});
			}
		} catch (err) {
			checks.push({
				name: "config",
				status: "fail",
				detail: `Could not parse .citadel/config.json: ${err instanceof Error ? err.message : String(err)}`,
			});
		}
	}

	// 4. Installed ACP CLIs & Ollama
	const acp = detectInstalledAcpClis();
	checks.push(
		acp.length > 0
			? { name: "agent CLIs", status: "ok", detail: `Detected: ${acp.join(", ")}` }
			: {
					name: "agent CLIs",
					status: "warn",
					detail: "No local ACP CLIs detected (claude, codex, opencode, gemini, ollama)",
					fix: "Install an ACP agent or configure ANTHROPIC_API_KEY / OPENAI_API_KEY for ai-sdk",
				},
	);

	if (acp.includes("ollama")) {
		const ollama = await checkOllamaReachable();
		checks.push(
			ollama.reachable
				? {
						name: "ollama",
						status: "ok",
						detail: `Reachable (${ollama.models.length} model${ollama.models.length === 1 ? "" : "s"})`,
					}
				: {
						name: "ollama",
						status: "warn",
						detail: "ollama CLI found, but http://127.0.0.1:11434 is not responding",
						fix: "ollama serve",
					},
		);
	}

	// 5. GitHub CLI (optional, for GitHubWatcher)
	if (hasCommand("gh")) {
		const auth = spawnSync("gh", ["auth", "status"], { encoding: "utf-8" });
		checks.push(
			auth.status === 0
				? { name: "github (gh)", status: "ok", detail: "Authenticated (GitHubWatcher ready)" }
				: {
						name: "github (gh)",
						status: "warn",
						detail: "gh installed but not authenticated",
						fix: "gh auth login",
					},
		);
	} else {
		checks.push({
			name: "github (gh)",
			status: "warn",
			detail: "gh CLI not installed (optional; required for GitHubWatcher PR tracking)",
			fix: "brew install gh && gh auth login",
		});
	}

	return {
		checks,
		ok: checks.every((c) => c.status !== "fail"),
	};
}
