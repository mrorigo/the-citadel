#!/usr/bin/env bun
import { existsSync, readFileSync } from "node:fs";
import { access, mkdir, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { startBridge } from "./bridge/index";
import { loadConfig } from "./config";
import { getPearls } from "./core/pearls";
import { ProjectRegistry } from "./core/projects";
import { getQueue } from "./core/queue";
import { DaemonServer } from "./daemon/server";
import { Conductor } from "./services/conductor";
import { GitHubWatcher } from "./services/github-watcher";
import { getWorkflowEngine } from "./services/workflow-engine";
import { WorktreeManager } from "./services/worktree-manager";

export { loadConfig, getPearls, getQueue, Conductor, getWorkflowEngine };

// Read version from package.json
const __dirname = dirname(fileURLToPath(import.meta.url));
const packageJson = JSON.parse(
	readFileSync(join(__dirname, "../package.json"), "utf-8"),
);
const version = packageJson.version;

export const program = new Command();

program
	.name("citadel")
	.description("The Citadel: A deterministic agent orchestration system")
	.version(version);

export function runCLI() {
	// --- Init Command ---

	program
		.command("init")
		.description("Initialize a new Citadel project (Foundry Mode)")
		.action(async () => {
			try {
				console.log("🏗️  Initializing The Citadel...");

				const cwd = process.cwd();
				const citadelDir = join(cwd, ".citadel");
				const formulasDir = join(citadelDir, "formulas");

				// 1. Create Directory Structure
				await mkdir(formulasDir, { recursive: true });
				console.log("✅ Created .citadel/ structure");

				// 2. Scaffold Config
				const configPath = join(citadelDir, "config.ts");
				try {
					await access(configPath);
					console.log("ℹ️  .citadel/config.ts already exists");
				} catch {
					const configTemplate = `
export default {
    env: 'development',
    providers: {
        ollama: {
            baseURL: 'http://localhost:11434/v1',
            model: 'llama3:8b', // Default local model
        },
    },
    agents: {
        worker: { 
            provider: 'ollama', 
            model: 'llama3:8b',
            mcpTools: ['filesystem:*']
        },
        gatekeeper: { 
            provider: 'ollama', 
            model: 'llama3:8b',
            mcpTools: ['filesystem:read_text_file', 'filesystem:list_directory']
        },

    },
    mcpServers: {
        filesystem: {
            command: 'npx',
            args: ['-y', '@modelcontextprotocol/server-filesystem'],
        },
    },
    worker: {
        timeout: 300,
        maxRetries: 3,
        costLimit: 1.00,
        min_workers: 1,
        max_workers: 5,
        load_factor: 1.0,
    },
    gatekeeper: {
        min_workers: 1,
        max_workers: 5,
        load_factor: 1.0,
    },
    pearls: {
        path: '.pearls',
        binary: 'prl',
        autoSync: true,
    },
};
`;
					await writeFile(configPath, configTemplate.trim());
					console.log("✅ Created .citadel/config.ts (Ollama default)");
				}

				// 3. Scaffold AGENTS.md
				const agentsPath = join(cwd, "AGENTS.md");
				try {
					await access(agentsPath);
					console.log("ℹ️  AGENTS.md already exists");
				} catch {
					const agentsTemplate = `
# Project Rules

## Setup
- Command: \`echo "No setup defined"\`

## Test
- Command: \`echo "No tests defined"\`

## Lint
- Command: \`echo "No lint defined"\`

## Behavior
- Always write a plan before coding.
`;
					await writeFile(agentsPath, agentsTemplate.trim());
					console.log("✅ Created AGENTS.md");
				}

				// 4. Scaffold Sample Formula
				const formulaPath = join(formulasDir, "hello_world.toml");
				try {
					await access(formulaPath);
				} catch {
					const formulaTemplate = `
formula = "hello_world"
description = "A friendly greeting workflow"

[vars.name]
description = "Who to greet"
required = true
default = "World"

[[steps]]
id = "greet"
title = "Say Hello to {{name}}"
description = "Create a file named hello_{{name}}.txt with a greeting."
`;
					await writeFile(formulaPath, formulaTemplate.trim());
					console.log("✅ Created .citadel/formulas/hello_world.toml");
				}

				// 5. Initialize Pearls
				console.log("🔄 Initializing Pearls DB...");
				const pearls = getPearls(join(cwd, ".pearls"));
				await pearls.init();
				console.log("✅ Pearls initialized");

				console.log("\n🚀 Citadel initialized successfully!");
				console.log("Try running:");
				console.log(
					'  citadel create "My First Run" -f hello_world -v name=Developer',
				);
				console.log("  citadel start");
			} catch (error) {
				console.error("❌ Init failed:", error);
				process.exit(1);
			}
		});

	program
		.command("start")
		.description("Start the Citadel Conductor service")
		.action(async () => {
			try {
				await loadConfig();
				const conductor = new Conductor();

				// Handle shutdown gracefully
				process.on("SIGINT", () => {
					console.log("\nReceived SIGINT. Stopping...");
					conductor.stop();
					process.exit(0);
				});

				conductor.start();

				// Keep alive
				console.log("Citadel Conductor started. Press Ctrl+C to stop.");

				// Prevent process exit
				await new Promise(() => { });
			} catch (error) {
				console.error("Failed to start Conductor:", error);
				process.exit(1);
			}
		});

	program
		.command("daemon")
		.description("Start the Citadel Conductor with HTTP + WebSocket Daemon API")
		.option("-p, --port <port>", "Port to listen on", "4141")
		.option("-H, --host <host>", "Host to bind to", "127.0.0.1")
		.option("-t, --token <token>", "Optional bearer token for remote/LAN access")
		.option("-s, --static-dir <dir>", "Optional static web UI directory to serve")
		.option("--no-conductor", "Start API server without auto-starting the Conductor loop")
		.action(async (options) => {
			try {
				const registry = new ProjectRegistry();
				let activeProjectId: string | null = null;
				const hasLocalPearls = (dir: string) => existsSync(join(dir, ".pearls"));

				if (hasLocalPearls(process.cwd())) {
					const reg = registry.register(process.cwd());
					activeProjectId = reg.id;
					registry.setLastActiveId(reg.id);
				} else {
					const lastId = registry.getLastActiveId();
					const lastProject = lastId ? registry.get(lastId) : undefined;
					const candidate =
						lastProject && hasLocalPearls(lastProject.path)
							? lastProject
							: registry.list().find((p) => hasLocalPearls(p.path));
					if (candidate) {
						process.chdir(candidate.path);
						activeProjectId = candidate.id;
						registry.setLastActiveId(candidate.id);
					}
				}

				const hasConfig = existsSync(join(process.cwd(), ".citadel", "config.ts"));
				const config = await loadConfig({ allowDefault: !hasConfig });
				const worktrees = new WorktreeManager({
					basePort: config.worktree?.basePort,
				});
				const conductor = new Conductor(
					undefined,
					undefined,
					config,
					undefined,
					undefined,
					worktrees,
				);
				const token = options.token || process.env.CITADEL_DAEMON_TOKEN;
				const daemon = new DaemonServer({
					conductor,
					worktrees,
					projectRegistry: registry,
					activeProjectId,
					host: options.host,
					port: Number.parseInt(options.port, 10),
					token,
					staticDir: options.staticDir,
				});
				const githubWatcher = new GitHubWatcher({
					pearls: conductor.getPearlsClient(),
					conductor,
					worktrees,
					autonomy: config.autonomy,
				});

				process.on("SIGINT", async () => {
					console.log("\nReceived SIGINT. Stopping daemon...");
					githubWatcher.stop();
					daemon.stop();
					await conductor.stop();
					worktrees.close();
					process.exit(0);
				});

				daemon.start();
				conductor.setSelfMcpUrl(`${daemon.url}/mcp`, token);
				if (options.conductor !== false && activeProjectId !== null) {
					await conductor.start();
					githubWatcher.start();
				}

				console.log(`Citadel Daemon running at ${daemon.url} (WS: /ws, MCP: /mcp). Press Ctrl+C to stop.`);
				await new Promise(() => {});
			} catch (error) {
				console.error("Failed to start Citadel Daemon:", error);
				process.exit(1);
			}
		});

	program
		.command("mcp-stdio")
		.description("Bridge stdio JSON-RPC 2.0 MCP traffic to a running Citadel Daemon /mcp endpoint")
		.requiredOption("-u, --url <url>", "HTTP MCP endpoint URL (e.g. http://127.0.0.1:4141/mcp)")
		.option("-t, --token <token>", "Optional bearer token (or set CITADEL_MCP_TOKEN)")
		.action(async (options) => {
			const token = options.token || process.env.CITADEL_MCP_TOKEN;
			const headers: Record<string, string> = { "content-type": "application/json" };
			if (token) headers.authorization = `Bearer ${token}`;

			let buffer = "";
			process.stdin.setEncoding("utf-8");
			process.stdin.on("data", async (chunk: string) => {
				buffer += chunk;
				const lines = buffer.split("\n");
				buffer = lines.pop() || "";

				for (const line of lines) {
					const trimmed = line.trim();
					if (!trimmed) continue;
					try {
						const res = await fetch(options.url, {
							method: "POST",
							headers,
							body: trimmed,
						});
						const text = await res.text();
						if (text.trim()) {
							process.stdout.write(`${text.trim()}\n`);
						}
					} catch (err) {
						let id: string | number | null = null;
						try {
							id = (JSON.parse(trimmed) as { id?: string | number | null }).id ?? null;
						} catch {
							// ignore
						}
						process.stdout.write(
							`${JSON.stringify({
								jsonrpc: "2.0",
								id,
								error: { code: -32000, message: String(err) },
							})}\n`,
						);
					}
				}
			});

			await new Promise<void>((resolveEnd) => {
				process.stdin.on("end", () => resolveEnd());
			});
		});

	program
		.command("reset-queue [pearlId]")
		.description(
			"Reset the Work Queue (Deletes persistence file or specific pearl tickets)",
		)
		.action(async (pearlId) => {
			try {
				if (pearlId) {
					await loadConfig();
					const queue = getQueue();
					console.log(`Resetting tickets for pearl: ${pearlId}...`);
					queue.resetPearl(pearlId);
					console.log(`Tickets for ${pearlId} have been cleared.`);
				} else {
					const dbPath = resolve(process.cwd(), ".citadel", "queue.sqlite");
					console.log(`Resetting entire queue at ${dbPath}...`);
					await unlink(dbPath);
					console.log("Queue reset successfully.");
				}
			} catch (error) {
				if (!pearlId && (error as { code?: string }).code === "ENOENT") {
					console.log("Queue file not found. Nothing to reset.");
				} else {
					console.error("Failed to reset queue:", error);
				}
			}
		});

	program
		.command("inspect <pearlId>")
		.description("Inspect the active ticket for a pearl")
		.action(async (pearlId) => {
			await loadConfig();
			const ticket = getQueue().getActiveTicket(pearlId);
			if (ticket) {
				console.log(JSON.stringify(ticket, null, 2));
			} else {
				console.log(`No active ticket found for ${pearlId}`);
			}
		});

	program
		.command("queue")
		.description("List all tickets in the work queue")
		.option("-s, --status <status>", "Filter by status (queued, processing, completed, failed)")
		.option("-j, --json", "Output in JSON format")
		.action(async (options) => {
			await loadConfig();
			const queue = getQueue();
			const tickets = queue.getAllTickets(options.status);

			if (options.json) {
				console.log(JSON.stringify(tickets, null, 2));
				return;
			}

			if (tickets.length === 0) {
				console.log("No tickets found in the queue.");
				return;
			}

			console.log("Work Queue:");
			console.log("=".repeat(80));
			console.log(
				`${"ID".padEnd(38)} | ${"Pearl ID".padEnd(20)} | ${"Status".padEnd(12)} | ${"Created At"}`,
			);
			console.log("-".repeat(80));
			for (const t of tickets) {
				const createdAt = new Date(t.created_at).toLocaleString();
				console.log(
					`${t.id.padEnd(38)} | ${t.pearl_id.padEnd(20)} | ${t.status.padEnd(12)} | ${createdAt}`,
				);
			}
			console.log("=".repeat(80));
		});

	program
		.command("bridge")
		.description("Start The Bridge (TUI Dashboard)")
		.action(async () => {
			await startBridge();
		});

	program
		.command("create <title>")
		.description("Create a new molecule from a formula")
		.option("-f, --formula <name>", "Formula name to use")
		.option("-v, --vars <items...>", "Variables key=value", [])
		.action(async (_title, options) => {
			if (!options.formula) {
				console.error("Error: --formula is required for citadel create");
				process.exit(1);
			}

			await loadConfig();
			const engine = getWorkflowEngine();
			await engine.init();

			// Parse variables
			const variables: Record<string, string> = {};
			if (options.vars) {
				for (const item of options.vars) {
					const [k, v] = item.split("=");
					if (k && v) variables[k] = v;
				}
			}

			try {
				const moleculeId = await engine.instantiateFormula(
					options.formula,
					variables,
				);
				console.log(`Successfully created molecule: ${moleculeId}`);
			} catch (error: unknown) {
				const err = error as Error;
				console.error("Failed to instantiate formula:", err.message);
				process.exit(1);
			}
		});

	if (import.meta.main) {
		program.parse(process.argv);
	}
}

if (import.meta.main) {
	runCLI();
}
