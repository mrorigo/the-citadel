# The Citadel User Guide

**The Citadel** is a deterministic agent orchestration engine. It compiles TOML workflow formulas into auditable task graphs (Molecules), isolates work in Git worktrees, enforces finite state machine (FSM) transitions, and drives either external coding agents (via ACP) or its built-in AI SDK runtime.

---

## 1. Prerequisites & Installation

Install four lightweight tools before running your first task:

### 1.1 Bun & Git
- **Git** (2.30+): `git --version`
- **Bun** (1.2+):
  ```bash
  curl -fsSL https://bun.sh/install | bash
  bun --version
  ```

### 1.2 Pearls (`prl`)
Citadel stores all task state, dependencies, and audit comments in a Git-backed JSONL ledger managed by [Pearls](https://github.com/mrorigo/pearls) (`prl`).

Install `prl` with Cargo (requires Rust):
```bash
cargo install --git https://github.com/mrorigo/pearls
prl --version
```
*(Or download a prebuilt binary from the [Pearls releases page](https://github.com/mrorigo/pearls/releases) and place it on your `PATH`.)*

### 1.3 The Citadel (`citadel`)
Install from source with Bun:
```bash
git clone https://github.com/mrorigo/the-citadel.git
cd the-citadel
bun install
bun link
citadel --version
```

### 1.4 An Agent Runtime
Choose **at least one**:
- **ACP Coding Agent (BYOS / local):** Claude Code (`@agentclientprotocol/claude-agent-acp`), Codex (`@agentclientprotocol/codex-acp`), Gemini CLI (`gemini --acp`), OpenCode (`opencode acp`), or Ollama-launched OpenCode (`ollama launch -y opencode -- acp`).
- **Built-in AI SDK Runtime:** Works out of the box with `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or a local [Ollama](https://ollama.com) server (`http://127.0.0.1:11434/v1`) — no external MCP server required.

---

## 2. Zero to First Completed Task

### Step 1: Prepare a Git repository
Pearls requires a Git repository with at least one commit:
```bash
mkdir my-citadel-demo && cd my-citadel-demo
git init -b main
git commit --allow-empty -m "chore: initial commit"
```

### Step 2: Initialize Citadel
```bash
citadel init
```
This creates:
- `.citadel/config.json` — runtime, provider, agent pool, and autonomy configuration.
- `.citadel/formulas/hello_world.toml` — a starter workflow formula.
- `AGENTS.md` — project-specific rules and frontmatter (`read_only`, `forbidden`).
- `.pearls/` — Git-backed task ledger (`issues.jsonl`, `config.toml`, and Git merge driver).

### Step 3: Configure `.citadel/config.json`
Edit `.citadel/config.json` to pick your runtime. Environment variables use `${ENV_VAR}` interpolation.

**Example A — Local Ollama with Citadel's built-in `ai-sdk` runtime:**
```json
{
  "env": "development",
  "providers": {
    "ollama": {
      "baseURL": "http://127.0.0.1:11434/v1",
      "apiKey": "ollama"
    }
  },
  "agents": {
    "worker": {
      "provider": "ollama",
      "model": "llama3:8b",
      "runtime": "ai-sdk",
      "minWorkers": 1,
      "maxWorkers": 3,
      "maxRetries": 3
    },
    "gatekeeper": {
      "provider": "ollama",
      "model": "llama3:8b",
      "runtime": "ai-sdk",
      "minWorkers": 1,
      "maxWorkers": 1
    }
  },
  "pearls": {
    "path": ".pearls",
    "binary": "prl",
    "autoSync": true
  }
}
```

**Example B — ACP worker (`codex`, `claude-code`, `opencode`, `ollama-opencode`, or `gemini`):**
```json
{
  "providers": {
    "anthropic": { "apiKey": "${ANTHROPIC_API_KEY}" }
  },
  "agents": {
    "worker": {
      "provider": "anthropic",
      "model": "claude-sonnet-5-5",
      "runtime": "acp",
      "acpPreset": "codex",
      "minWorkers": 1,
      "maxWorkers": 3
    },
    "gatekeeper": {
      "provider": "anthropic",
      "model": "claude-sonnet-5-5",
      "runtime": "ai-sdk",
      "minWorkers": 1,
      "maxWorkers": 1
    }
  },
  "pearls": {
    "path": ".pearls",
    "binary": "prl",
    "autoSync": true
  },
  "worktree": {
    "enabled": true
  }
}
```

### Step 4: Start the Citadel Daemon
In terminal 1:
```bash
citadel daemon --port 4141
```
*(Prefer a terminal dashboard? Run `citadel bridge`. Prefer headless without HTTP? Run `citadel start`.)*

### Step 5: Create and Complete Your First Task
In terminal 2, instantiate the `hello_world` formula:
```bash
citadel create "My First Run" --formula hello_world --vars name=Developer
```
Watch the task move through the FSM:
```bash
prl list
```
1. Citadel compiles `hello_world.toml` into a **Molecule** (`open`).
2. A **Worker** claims the step (`in_progress`), creates `hello_Developer.txt`, and calls `submit_work` (`verify`).
3. The **Gatekeeper** verifies the file on disk and calls `approve_work` (`done`).

Inspect the completed task and generated file:
```bash
ls -la hello_Developer.txt
prl list --status done
```

---

## 3. Core Concepts

### 3.1 Pearl Lifecycle (FSM)
Every task moves through deterministic states:
```text
open → in_progress ⇄ needs_human → verify → review → done
```
- **`open`**: Ready to run once all `needs` dependencies are `done`.
- **`in_progress`**: Claimed by a worker in the pool.
- **`needs_human`**: Paused by `ask_decision`, a protected-path fence, or exceeding `maxRejections`.
- **`verify`**: Submitted by a worker and awaiting automated Gatekeeper review.
- **`review`**: Passed Gatekeeper; awaiting PR merge or human approval.
- **`done`**: Completed and archived.

### 3.2 Formulas & 3-Tier Resolution
Formulas are declarative TOML workflows supporting `needs`, `if`, `for`, `on_failure`, typed `output_schema`, and Dynamic Data Piping (`{{steps.plan.output}}`). See [FORMULA-REFERENCE.md](./FORMULA-REFERENCE.md) for the full specification.

Formulas and instruction files resolve in three layers (highest priority first):
1. **Project:** `<repo>/.citadel/formulas/` and `<repo>/.citadel/instructions/`
2. **User:** `~/.citadel/formulas/` and `~/.citadel/instructions/`
3. **Built-in defaults:** `$CITADEL_DEFAULT_FORMULAS_DIR` and `$CITADEL_DEFAULT_INSTRUCTIONS_DIR`

### 3.3 Worktree Isolation & Autonomy Fences
Add `isolation = "worktree"` to any formula (or `"worktree": { "enabled": true }` in `.citadel/config.json`) to give each Molecule its own sibling Git worktree under `../.citadel-worktrees/`, branch (`citadel/<slug>-<id>`), and unique `PORT` in `.env.worktree`.

Configure guardrails under `"autonomy"` in `.citadel/config.json`:
- `requireHumanApprovalOn`: Glob patterns (default `["**/auth/**", "**/billing/**", "**/migrations/**"]`) that pause execution into `needs_human`.
- `maxFilesChanged` / `maxLinesChanged`: Mechanical diff-size fences (defaults: `25` files / `1000` lines).
- `maxRejections`: Maximum Gatekeeper rejections (default: `2`) before escalating to `needs_human`.
- `lightsOut` / `defaultSandboxForLightsOut`: Automatically wraps ACP workers in ephemeral Docker sandboxes mounted strictly to their worktree.
- `autoMerge`: Allows `GitHubWatcher` to merge passing PRs that stay inside all fences.

### 3.4 Project Brain (`.citadel/brain/`)
Markdown files in `.citadel/brain/concepts/` and `.citadel/brain/decisions/` (ADRs) are indexed in SQLite FTS5 and selectively injected into agent prompts based on each ticket's paths and keywords.

---

## 4. Daemon API & Built-In MCP Server

When `citadel daemon` is running on `:4141`:
- **REST API (`/api/*`):** `/api/health`, `/api/config`, `/api/projects`, `/api/models?preset=...`, `/api/pearls`, `/api/molecules`, `/api/goals`, `/api/formulas`, `/api/brain`, `/api/worktrees`.
- **WebSocket (`/ws`):** Real-time stream of `conductor:status`, `pearl:updated`, `runtime:update`, `decision:requested`, and `worktree:*` events.
- **MCP Server (`POST /mcp`):** Streamable HTTP MCP exposing `list_tickets`, `get_ticket`, `create_ticket`, `list_formulas`, `instantiate_formula`, `create_goal`, `ask_decision`, `submit_work`, `delegate_task`, `report_progress`, and `approve_ticket`. For stdio-only MCP clients, bridge with `citadel mcp-stdio --url http://127.0.0.1:4141/mcp`.

---

## 5. CLI Quick Reference

| Command | Description |
| --- | --- |
| `citadel init` | Initialize `.citadel/config.json`, `AGENTS.md`, `hello_world.toml`, and `.pearls/`. |
| `citadel daemon [opts]` | Start HTTP + WebSocket + MCP daemon (`-p`, `-H`, `-t`, `-s`, `--no-conductor`). |
| `citadel create <title> -f <formula> -v k=v` | Instantiate a formula into a Molecule. |
| `citadel start` | Run the headless Conductor loop without HTTP. |
| `citadel bridge` | Launch the Ink terminal dashboard. |
| `citadel mcp-stdio -u <url>` | Bridge stdio MCP traffic to a running daemon's `/mcp` endpoint. |
