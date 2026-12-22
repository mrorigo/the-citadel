import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const CODEX_MODELS = [
	"gpt-6.3-astra",
	"gpt-6.2-astra",
	"gpt-6.2-sol",
	"gpt-6.1-terra",
	"gpt-6.1-sol",
	"gpt-6-astra",
	"gpt-6-sol",
	"gpt-6-luna",
];

const CLAUDE_MODELS = [
	"claude-opus-5-5",
	"claude-sonnet-5-5",
	"claude-haiku-5-5",
	"claude-fable-5-2",
	"opus",
	"sonnet",
	"haiku",
];

const GEMINI_MODELS = ["gemini-2.5-pro", "gemini-2.5-flash"];

export function discoverPresetModels(preset: string): string[] {
	let models: string[] = [];

	if (preset === "ollama-opencode") {
		const res = spawnSync("ollama", ["ls"], { encoding: "utf-8", timeout: 5000 });
		if (res.status === 0 && res.stdout) {
			models = res.stdout
				.split("\n")
				.slice(1)
				.map((line) => line.trim().split(/\s+/)[0] || "")
				.filter((name) => name.length > 0);
		}
	} else if (preset === "opencode") {
		const res = spawnSync("opencode", ["models"], { encoding: "utf-8", timeout: 8000 });
		if (res.status === 0 && res.stdout) {
			models = res.stdout
				.split("\n")
				.map((line) => line.trim())
				.filter((line) => line.length > 0 && line.includes("/") && !line.includes(" "));
		}
	} else if (preset === "codex") {
		const codexConfigPath = join(homedir(), ".codex", "config.toml");
		let configured: string | null = null;
		if (existsSync(codexConfigPath)) {
			try {
				const raw = readFileSync(codexConfigPath, "utf-8");
				const match = raw.match(/^\s*model\s*=\s*"([^"]+)"/m);
				if (match?.[1]) configured = match[1].trim();
			} catch {
				// ignore unreadable config
			}
		}
		models = configured
			? [configured, ...CODEX_MODELS.filter((m) => m !== configured)]
			: CODEX_MODELS;
	} else if (preset === "claude-code") {
		models = CLAUDE_MODELS;
	} else if (preset === "gemini") {
		models = GEMINI_MODELS;
	}

	return Array.from(new Set(models));
}
