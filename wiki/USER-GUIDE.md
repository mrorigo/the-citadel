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

#### Unblocking `needs_human` Tasks
When an agent calls `ask_decision`, touches a protected path, or exceeds `maxRejections`, the Pearl pauses in `needs_human` and emits a `decision:requested` WebSocket event. To unblock it:

1. **Via CLI:**
   ```bash
   citadel decide <pearl-id> --option approve --message "Proceed with option A"
   ```
2. **Via Daemon HTTP API:**
   ```bash
   curl -X POST http://127.0.0.1:4141/api/pearls/<pearl-id>/decision \
     -H "Content-Type: application/json" \
     -d '{"optionId": "approve", "freeText": "Proceed with option A", "recordAdr": false}'
   ```
   This records `context.last_decision` (and appends to `context.decisions`), removes the `needs_human` block, and moves the Pearl back to `open` so a worker can resume it.
2. **Via MCP:** Call `approve_ticket` on the daemon's `/mcp` endpoint.
3. **Via Pearls CLI:** Inspect the blocker with `prl show <pearl-id>` and update status with `prl update <pearl-id> --status open`.

### 3.2 Formulas, Instructions & 3-Tier Resolution
Formulas are declarative TOML workflows supporting `needs`, `if`, `for`, `on_failure`, typed `output_schema`, and Dynamic Data Piping (`{{steps.plan.output}}`). See [FORMULA-REFERENCE.md](./FORMULA-REFERENCE.md) for the full specification.

Prompt instructions are Markdown files injected automatically into agent system prompts:
- **Role instructions:** `role-worker.md`, `role-gatekeeper.md`, `role-router.md` — applied to every task for that role.
- **Tag instructions:** `tag-<label>.md` (e.g., `tag-planning.md`, `tag-security.md`) — appended whenever a Pearl carries the matching label.

Both formulas and instruction files resolve in three layers (highest priority first):
1. **Project:** `<repo>/.citadel/formulas/` and `<repo>/.citadel/instructions/`
2. **User:** `~/.citadel/formulas/` and `~/.citadel/instructions/`
3. **Built-in defaults:** `$CITADEL_DEFAULT_FORMULAS_DIR` and `$CITADEL_DEFAULT_INSTRUCTIONS_DIR`

### 3.3 Worktree Isolation, Parallel Slots & Autonomy Fences
Add `isolation = "worktree"` to any formula (or `"worktree": { "enabled": true, "parallelSlots": 3 }` in `.citadel/config.json`) to give each Molecule or Goal its own sibling Git worktree under `../.citadel-worktrees/`, branch (`citadel/<slug>-<id>`), and unique `PORT` in `.env.worktree`.

- **Parallel warm worktree slots (`worktree.parallelSlots`, default `3`):** When multiple ready Goal tickets have disjoint `affected_files` (and do not touch shared root manifests), Citadel runs them concurrently in reusable warm worktree slots, preserving build caches (`target/`, `node_modules/`), and lands each approved ticket onto the Goal branch via serialized rebase and fast-forward.
- **Clean-checkout integration gate:** Before `land_worktree` lands a branch on `main` or opens a PR, Citadel verifies the branch in a clean temporary checkout (running `worktree.setupCommand` when configured) to catch untracked or gitignored worktree leaks.
- **Mechanical proof runner & Tree-SHA cache:** On `submit_work`, Citadel executes required `command` proofs automatically, caches clean-worktree passes in `.citadel/proof-cache.sqlite` keyed by `(HEAD^{tree}, command)` (60-minute TTL), blocks failing submissions before Gatekeeper invocation, and injects `## Mechanically Verified Proofs` into the Gatekeeper prompt.

Configure guardrails under `"autonomy"` in `.citadel/config.json`:
- `requireHumanApprovalOn`: Glob patterns (default `["**/auth/**", "**/billing/**", "**/migrations/**"]`) that pause execution into `needs_human`.
- `maxFilesChanged` / `maxLinesChanged`: Mechanical diff-size fences (defaults: `25` files / `1000` lines).
- `maxRejections`: Maximum Gatekeeper rejections (default: `4`) before routing to bounded Architect Triage or escalating to `needs_human`.
- `maxTriageAttempts` / `triageRole`: Runs a bounded, read-only Architect Triage pass (default: `1` attempt using `"architect"`; set `0` to disable, or override per formula/step via `triage`) when a worker calls `fail_work` or reaches `maxRejections`. Triage calls `resolve_triage` to either reopen with concrete guidance (granting at most 2 remaining Gatekeeper attempts) or escalate to `needs_human` with a plain-language diagnosis. If triage crashes or exits without calling `resolve_triage`, Citadel falls back directly to `needs_human`.
- `autoDraftGatekeeperLessons`: Controls whether Gatekeeper rejections automatically create Brain lesson candidates (default: `false`).
- `lightsOut` / `defaultSandboxForLightsOut`: Automatically wraps ACP workers in ephemeral Docker sandboxes mounted strictly to their worktree.
- `autoMerge`: Allows `GitHubWatcher` to merge passing PRs that stay inside all fences.

### 3.4 GitHubWatcher (PR Tracking & Auto-Merge)
When running `citadel daemon` with the Conductor active, `GitHubWatcher` automatically polls every 30 seconds for Pearls in the **`review`** state that have a `pr_url` recorded in `metadata.pr_url` or `context.pr_url`.

**Prerequisite:** The GitHub CLI (`gh`) must be installed and authenticated (`gh auth login`).

On each poll cycle, `GitHubWatcher` runs `gh pr view <pr_url>` to inspect `state`, `reviewDecision`, `mergeStateStatus`, and `statusCheckRollup`:

1. **PR already merged (`state === "MERGED"`):**
   - Transitions the Pearl from `review` → `done` and stores the snapshot in `context.pr_status`.
   - Emits `pearl:updated` over WebSocket.
   - Cleans up the Molecule's Git worktree (if active) and emits `worktree:cleaned`.
2. **PR still open (`state === "OPEN"`):**
   - Computes the changed files against `origin/main` (falling back to `main` or `master`) inside the active worktree.
   - Evaluates the `autonomy` policy:
     - No changed file matches `requireHumanApprovalOn`.
     - File count does not exceed `maxFilesChanged`.
     - All GitHub status checks are passing (`SUCCESS`, `NEUTRAL`, or `SKIPPED`).
     - `autonomy.autoMerge` is `true`.
   - **If all checks pass:** runs `gh pr merge <pr_url> --squash --delete-branch`, marks the Pearl `done`, and cleans up the worktree.
   - **Otherwise:** keeps the Pearl in `review`, writes `context.pr_status` and `context.autonomy_evaluation` (including the exact reason auto-merge was skipped), and emits `pearl:updated`.

To enable auto-merge in `.citadel/config.json`:
```json
{
  "autonomy": {
    "autoMerge": true,
    "maxFilesChanged": 25,
    "requireHumanApprovalOn": ["**/auth/**", "**/billing/**", "**/migrations/**"]
  }
}
```
*(By default, `autoMerge` is `false`, so `GitHubWatcher` only tracks PR status and closes out Pearls/worktrees once a human merges the PR.)*

### 3.5 Project Brain (`.citadel/brain/`)
Markdown files in `.citadel/brain/concepts/` and `.citadel/brain/decisions/` (ADRs) are indexed in SQLite FTS5 and resolved from the main repository root (even when agents run inside isolated worktrees). Citadel always pins `concepts/invariants` and `concepts/architecture` ahead of ticket-matched FTS5 results so cross-cutting invariants stay visible to Workers, Gatekeepers, and Phase Integration Audits.

### 3.6 Project Rules (`AGENTS.md` Frontmatter)
`AGENTS.md` in your repository root accepts optional YAML frontmatter that Citadel enforces mechanically on file-access tools:
```markdown
---
read_only:
  - "package-lock.json"
  - "migrations/**"
forbidden:
  - ".env*"
  - "**/*.secret"
ignore:
  - "dist/**"
  - "coverage/**"
---
# Project Guidelines
...
```
- `forbidden`: Hidden from directory listings/searches and blocked from reads/writes.
- `read_only`: Agents may inspect these paths but cannot modify them.
- `ignore`: Excluded from default directory/search scans to keep context clean.

### 3.7 ACP Presets & External `mcpServers`
When `"runtime": "acp"` is set on an agent in `.citadel/config.json`, choose an `acpPreset`:

| Preset | Underlying Command | Notes |
| --- | --- | --- |
| `codex` | `npx -y @agentclientprotocol/codex-acp` | Uses local Codex CLI auth. |
| `claude-code` | `npx -y @agentclientprotocol/claude-agent-acp` | Uses local Claude Code auth. |
| `opencode` | `opencode acp` | Supports `provider/model` IDs from `opencode models`. |
| `ollama-opencode` | `ollama launch -y opencode -- acp` | Runs OpenCode against local Ollama models (`ollama ls`). |
| `gemini` | `gemini --acp` | Uses local Gemini CLI auth. |

To attach external MCP servers (such as GitHub) to agents, add an `"mcpServers"` block to `.citadel/config.json`:
```json
{
  "mcpServers": {
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "${GITHUB_TOKEN}" }
    }
  }
}
```

### 3.8 Multi-Workspace Management
Citadel tracks registered repositories in `~/.citadel/projects.json` (remembering `lastActiveProjectId`). You can start `citadel daemon` even outside an initialized repo and manage workspaces at runtime via the Daemon API:
- `GET /api/projects` — list registered workspaces and the active project.
- `POST /api/projects` — register a repository path.
- `POST /api/projects/:id/activate` — switch the active workspace and restart the Conductor on it.
- `POST /api/projects/:id/init` — initialize `.citadel/` and `.pearls/` inside a registered workspace.

### 3.9 Custom Agent Roles & Specialized Verifiers
`agents` in `.citadel/config.json` is not limited to `worker` and `gatekeeper` — Citadel spawns a dedicated pool for every role you define:
- **`kind`**: `"worker"` (default) or `"gatekeeper"`. Gatekeeper roles run `EvaluatorAgent` (`approve_work`, `reject_work`, `fail_work`) and handle `verify` pearls.
- **`readOnly`**: When `true` on a worker role (e.g. `architect` or `planner`), disables `write_file`, `edit_file`, and `run_command` while keeping read/search and workflow tools.
- **Routing:** Target a custom worker in a formula step with `agent = "architect"` (or `pearl.assignee` / `context.role`), and target a specialized verifier with `verifier = "security-gatekeeper"` (or `context.verifier`). Each role automatically loads `.citadel/instructions/role-<name>.md`.

```json
{
  "agents": {
    "architect": {
      "provider": "anthropic",
      "model": "claude-opus-5-5",
      "kind": "worker",
      "readOnly": true,
      "minWorkers": 0,
      "maxWorkers": 1
    },
    "security-gatekeeper": {
      "provider": "anthropic",
      "model": "claude-sonnet-5-5",
      "kind": "gatekeeper",
      "minWorkers": 0,
      "maxWorkers": 1
    }
  }
}
```

---

## 4. Daemon API & Built-In MCP Server

When `citadel daemon` is running on `:4141`:
- **REST API (`/api/*`):** `/api/health`, `/api/config`, `/api/projects`, `/api/models?preset=...`, `/api/pearls`, `/api/molecules`, `/api/goals`, `/api/formulas`, `/api/brain`, `/api/worktrees`.
- **WebSocket (`/ws`):** Real-time stream of `conductor:status`, `pearl:updated`, `runtime:update`, `decision:requested`, and `worktree:*` events.
- **MCP Server (`POST /mcp`):** Streamable HTTP MCP exposing `list_tickets`, `get_ticket`, `create_ticket`, `list_formulas`, `instantiate_formula`, `create_goal`, `ask_decision`, `submit_work`, `fail_work`, `resolve_triage`, `record_proof`, `approve_work`, `reject_work`, `integrate_worktree`, `delegate_task`, `report_progress`, and `approve_ticket`. For stdio-only MCP clients, bridge with `citadel mcp-stdio --url http://127.0.0.1:4141/mcp`.

---

## 5. CLI Quick Reference

| Command | Description |
| --- | --- |
| `citadel init` | Initialize `.citadel/config.json` (auto-detecting local agents/Ollama), `AGENTS.md`, `hello_world.toml`, and `.pearls/`. |
| `citadel doctor` | Run preflight checks for Git, `prl`, `.citadel/config.json`, ACP CLIs, Ollama, and `gh auth`. |
| `citadel daemon [opts]` | Start HTTP + WebSocket + MCP daemon (`-p`, `-H`, `-t`, `-s`, `--no-conductor`). |
| `citadel create <title> -f <formula> -v k=v` | Instantiate a formula into a Molecule. |
| `citadel watch [pearlId]` | Stream live FSM transitions, agent updates, and `needs_human` alerts from the daemon. |
| `citadel decide <pearlId> [-o <opt>] [-m <msg>]` | Resolve a `needs_human` decision and resume the Pearl. |
| `citadel formula list` | List all discovered formulas across project, user, and built-in layers. |
| `citadel formula validate [name]` | Validate formula DAGs (step references, cycles, and configured roles). |
| `citadel start` | Run the headless Conductor loop without HTTP. |
| `citadel bridge` | Launch the Ink terminal dashboard. |
| `citadel queue [-s <status>] [-j]` | List work-queue tickets (`queued`, `processing`, `completed`, `failed`). |
| `citadel inspect <pearlId>` | Inspect the active queue ticket and state for a specific Pearl. |
| `citadel reset-queue [pearlId]` | Clear a stalled Pearl's ticket (or reset the entire queue if omitted). |
| `citadel mcp-stdio -u <url>` | Bridge stdio MCP traffic to a running daemon's `/mcp` endpoint. |
| `citadel runner --connect <url> --token <token>` | Connect this machine as a remote execution runner to a Citadel Daemon. |

---

## 15. Remote Runners

Remote Runners let a single Citadel Daemon dispatch worker and gatekeeper jobs to paired remote machines (a Mac mini, Linux GPU workstation, or cloud VM) over an **outbound-only WebSocket** — no open inbound firewall ports and no SSH keys required on the remote host.

### How It Works
1. The remote machine dials *out* to `ws://<daemon-host>:4141/ws/runner` (works over LAN, Tailscale, or Cloudflare Tunnel).
2. When a job starts, the daemon creates a `git bundle` of the task's worktree `HEAD` and serves it over HTTP (`GET /api/runners/jobs/:jobId/bundle`).
3. The runner unpacks the bundle into a temporary directory, runs the configured runtime (`acp` or `docker-sandbox`) with the daemon's `/mcp` endpoint injected, and streams live updates and permission requests back to the daemon.
4. When the agent commits its work, the runner uploads a delta `git bundle` (`baseSha..HEAD`) back to the daemon, which fast-forwards the local worktree branch.

### Pairing a Remote Machine

On the daemon host, generate a one-time pairing token:

```bash
curl -X POST http://127.0.0.1:4141/api/runners/token \
  -H "Content-Type: application/json" \
  -d '{"name":"mac-mini","connectUrl":"http://100.64.0.10:4141"}'
```

The response includes a ready-to-paste `command`. Run it on the remote machine:

```bash
citadel runner \
  --connect ws://100.64.0.10:4141 \
  --token ctd_rnr_... \
  --name "mac-mini" \
  --tags macos,ollama \
  --max-jobs 2
```

### Routing an Agent Role to Remote Runners

In `.citadel/config.json`, set `runtime: "remote"` on any worker or gatekeeper role:

```json
{
  "agents": {
    "worker": {
      "provider": "openai",
      "model": "gpt-6-luna",
      "runtime": "remote",
      "remoteRuntime": "acp",
      "acpPreset": "codex",
      "runnerTags": ["linux", "gpu"]
    }
  }
}
```

- `remoteRuntime`: Which runtime the runner executes locally (`"acp"` or `"docker-sandbox"`, defaults to `"acp"`).
- `runnerTags`: Optional capability filter (all listed tags must match).
- `runnerId`: Optional pin to a specific connected runner.

### Security Notes
- Runner tokens are stored as SHA-256 hashes in `~/.citadel/runners.json` and are never returned by `GET /api/runners`.
- Revoke any paired runner at any time with `DELETE /api/runners/<runnerId-or-tokenId>`.
- Use `wss://` (via Tailscale, Caddy, or Cloudflare Tunnel) when connecting runners over untrusted networks.

---

## 16. Operator Reliability: Leases, Sweeper, Session Handover & Proofs

- **Queue Leases & Controls:** Every claimed ticket holds a renewable lease (`lease_expires_at`, refreshed every 10s by `Hook`). Expired leases are automatically requeued by `Conductor`. Operators can manually manage ownership via `POST /api/pearls/:id/reassign`, `POST /api/pearls/:id/wake`, and `POST /api/pearls/:id/requeue`.
- **Stuck-Work Sweeper:** `Conductor` periodically classifies active pearls (`running-but-stale`, `orphaned-runtime`, `retry-exhausted`, while leaving `waiting-decision` and `waiting-ci` untouched). After `autonomy.maxStaleRecoveries` (default `1`), stuck tasks escalate to `needs_human` with a Decision Card (**Requeue & resume** / **Restart step fresh** / **Pause**).
- **Session Continuity:** Saved ACP sessions are exposed on `GET /api/pearls/:id`. Use `POST /api/pearls/:id/resume` to resume the exact session, or `POST /api/pearls/:id/handover` to clear the old session and start a fresh one seeded with a deterministic recap of recent comments and worktree Git state.
- **Proof & Acceptance Artifacts:** Formula steps can declare `proofs = [{ kind = "command", label = "Unit tests", command = "bun test", required = true }]`. Agents record results via the `record_proof` MCP tool (or operators via `POST /api/pearls/:id/proofs/run`), and `approve_work` blocks approval until every required proof has passed.

---

## 17. Runtime Observability, ChatOps & Autonomy Presets

- **Runtime Telemetry & Activity Search:** `Conductor` tracks normalized runtime states (`starting`, `working`, `waiting_permission`, `waiting_decision`, `rate_limited`, `stale`, `idle`) and structured usage metrics (context tokens, cost, rate-limit reset). All runtime updates are redacted for common secrets and indexed in `.citadel/activity.sqlite` (FTS5), queryable via `GET /api/pearls/:id/activity?q=<query>&kind=<kind>`.
- **ChatOps & Needs-You Routing:** Configure `notifications` in `.citadel/config.json` to route Decision Cards to **Telegram** (bidirectional long-polling behind NAT, inline buttons, `/reply <pearlId> <text>`), **Slack** (Incoming Webhook or Bot Token + Socket Mode), or a **Generic Webhook** (HMAC-SHA256 signed). Test with `POST /api/chatops/test` or submit signed replies to `POST /api/chatops/callback`.
- **Autonomy Presets:** Set `autonomy.preset` (or per-ticket `context.autonomy_preset`) to `"strict-review"`, `"trusted-local"`, `"lights-out-safe"`, or `"remote-worker-sandboxed"`. Resolved policies are enforced during permission evaluation and exposed as `effectivePolicy` on `GET /api/pearls/:id`.
