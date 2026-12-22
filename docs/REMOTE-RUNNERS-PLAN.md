# Remote Runners Architecture & Implementation Plan

> **Goal:** Allow a single Citadel Daemon to dispatch worker and gatekeeper jobs to paired remote machines (Mac mini, Linux GPU workstation, cloud VM) over an outbound-only WebSocket, with zero inbound firewall ports, zero SSH keys on runners, and full parity with local workers (live activity streaming, autonomy fences, and Citadel MCP tools).

---

## 1. Architecture Overview

```mermaid
flowchart LR
    subgraph ControlPlane["Control Plane (Host Machine)"]
        ClientUI["CLI / WebSocket Clients"]
        Daemon["Citadel Daemon (:4141)<br/>RunnerHub (/ws/runner) + /mcp + /api/runners/*"]
        Repo["Local Git Repo & Worktrees"]
        ClientUI <--> Daemon
        Daemon <--> Repo
    end

    subgraph Runner["Remote Runner (Mac mini / Linux Box / VM)"]
        Client["citadel runner<br/>Outbound WS + HTTP Bundle Client"]
        WT["Temp Isolated Worktree"]
        RT["ACPRuntime / AISDKRuntime / DockerSandbox"]
        Client --> WT --> RT
    end

    Client -- "1. Outbound WSS + Bearer Token" --> Daemon
    Daemon -- "2. GET /api/runners/jobs/:id/bundle" --> Client
    RT -- "3. MCP calls (/mcp)" --> Daemon
    Client -- "4. Stream runtime:update + permission:request" --> Daemon
    Client -- "5. POST /api/runners/jobs/:id/bundle (delta)" --> Daemon
```

### Core Design Principles
1. **Outbound-Only Transport:** Runners dial *out* to `ws://<host>:4141/ws/runner` (or `wss://` over Tailscale / Cloudflare Tunnel). No open inbound ports required on remote machines.
2. **Zero-Config MCP:** The runner injects `<daemonUrl>/mcp` (with the runner's bearer token) into its local `ACPRuntime`, so remote Codex, Claude Code, OpenCode, and Ollama agents automatically get `submit_work`, `ask_decision`, `approve_work`, `reject_work`, and `fail_work`.
3. **Git Sync via `git bundle` over HTTP:**
   - On job start, the daemon creates a bundle of the target branch/HEAD and serves it at `GET /api/runners/jobs/:jobId/bundle`.
   - The runner clones/unpacks the bundle into a fresh temp worktree, runs the agent, and uploads a delta bundle (`baseSha..HEAD`) to `POST /api/runners/jobs/:jobId/bundle`.
   - The daemon fetches the delta bundle directly into the local worktree branch so diffs and fast-forward merges behave identically to local workers.
   - Works on private, local-only repositories with no GitHub remote or SSH keys on the runner. *(Shallow/shared-remote optimization for multi-GB monorepos is deferred until needed.)*
4. **Runtime Parity:** `RemoteWorkerRuntime` implements the standard `WorkerRuntime` interface, so Conductor pools, Gatekeepers, workflows, and event subscribers require no special-case orchestration logic.

---

## 2. Protocol & API Specification

### 2.1 Runner WebSocket (`/ws/runner`)
Authenticated via `Authorization: Bearer <runner-token>` header (or `?token=...`).

**Runner → Daemon:**
- `runner:hello` — `{ runnerId, name, hostname, os, arch, tags, maxConcurrency, acpAgents, ollamaModels }`
- `runner:heartbeat` — `{ runnerId, activeJobs, loadAvg?, freeMemMb? }` (every 15s)
- `job:update` — `{ jobId, pearlId, update: RuntimeUpdate }` (relayed live to daemon WS subscribers)
- `job:permission_request` — `{ jobId, requestId, request: RuntimePermissionRequest }`
- `job:result` — `{ jobId, status: "completed" | "failed" | "cancelled", output, hasBundle: boolean, headSha?: string, error?: string }`

**Daemon → Runner:**
- `runner:welcome` — `{ runnerId, accepted: true }`
- `job:start` — `{ jobId, pearl, role, prompt, systemInstructions, agentConfig, baseSha, bundleUrl, uploadUrl, mcpUrl, mcpToken }`
- `job:permission_response` — `{ jobId, requestId, decision: { decision: "allow" | "deny" | "needs_human", optionId?: string } }`
- `job:cancel` — `{ jobId }`

**Daemon Broadcast Events (to `/ws` clients):**
- `runner:connected` — `{ runner }` (sanitized metadata, never includes tokens)
- `runner:disconnected` — `{ runnerId }`
- `runner:updated` — `{ runner }` (active jobs / heartbeat changes)

### 2.2 Daemon REST Endpoints (`src/daemon/routes/runners.ts`)
- `GET /api/runners` — list connected runners (status, capabilities, active/max slots, last heartbeat, tags).
- `POST /api/runners/token` — generate & persist a pairing token in `~/.citadel/runners.json` and return a ready-to-paste `citadel runner --connect ... --token ...` command.
- `DELETE /api/runners/:id` — disconnect and revoke a runner token.
- `GET /api/runners/jobs/:jobId/bundle` — stream the base `git bundle` for an active job (authenticated with runner token).
- `POST /api/runners/jobs/:jobId/bundle` — receive the delta `git bundle` uploaded by the runner and store it for `RemoteWorkerRuntime` to fetch into the local branch.

### 2.3 Config Schema (`src/config/schema.ts`)
Extend `agents.<role>`:
- `runtime`: `"ai-sdk" | "acp" | "docker-sandbox" | "remote"`
- `remoteRuntime`: optional `"acp" | "ai-sdk" | "docker-sandbox"` (which runtime the remote runner uses to execute the job; defaults to `"acp"`).
- `runnerTags`: `string[]` (optional capability filter, e.g. `["linux", "gpu"]`).
- `runnerId`: `string` (optional pin to a specific runner).

---

## 3. Phased Implementation Plan

### Milestone 1 — `RunnerHub` & Bundle Routes
- [ ] `src/daemon/runner-hub.ts` — WebSocket registry, token store (`~/.citadel/runners.json`), heartbeat pruning (45s timeout), capability-based runner selection (`selectRunner(tags, runnerId)`), job lifecycle tracking, and `permission_request` / `permission_response` round-trip.
- [ ] `src/daemon/routes/runners.ts` — `GET /api/runners`, `POST /api/runners/token`, `DELETE /api/runners/:id`, `GET/POST /api/runners/jobs/:jobId/bundle`.
- [ ] Wire `/ws/runner`, `routes/runners.ts`, and `runner:*` broadcast events into `src/daemon/server.ts` (keeping `server.ts` under 500 complexity).
- [ ] Unit tests for `RunnerHub` registration, tag matching, concurrency limits, and token verification.

### Milestone 2 — `RemoteWorkerRuntime`
- [ ] Add `"remote"`, `remoteRuntime`, `runnerTags`, and `runnerId` to `src/config/schema.ts`.
- [ ] `src/runtimes/remote.ts` — implements `WorkerRuntime`:
  - Creates a temporary `git bundle create <file> HEAD` from `req.workspacePath`.
  - Dispatches `job:start` through `RunnerHub` and awaits `job:result` (respecting `AbortSignal` → `job:cancel`).
  - Relays `job:update` → `req.onUpdate` and `job:permission_request` → `req.onPermissionRequest`.
  - On completion with `hasBundle: true`, runs `git fetch <deltaBundle> HEAD` and fast-forwards/resets the local worktree branch to `FETCH_HEAD`.
- [ ] Register `"remote"` in `RuntimeRegistry` (`src/runtimes/index.ts`) and pass `RunnerHub` from `DaemonServer` → `Conductor`.
- [ ] Integration test: in-process `DaemonServer` + `RunnerClient` executing a mock job end-to-end with a real Git bundle round-trip.

### Milestone 3 — `citadel runner` CLI & Documentation
- [ ] `src/services/runner-client.ts` — outbound WebSocket client with exponential-backoff reconnect, local capability detection (`detectInstalledAcpClis()`, `checkOllamaReachable()`), temp worktree unpacking from `bundleUrl`, local execution via `ACPRuntime` / `AISDKRuntime` / `DockerSandboxRuntime`, delta bundle creation (`git bundle create <out> <baseSha>..HEAD`), upload to `uploadUrl`, and cleanup.
- [ ] Wire `citadel runner --connect <url> --token <token> [--name <name>] [--tags <csv>] [--max-jobs <n>]` in `src/cli.ts`.
- [ ] Add a **Remote Runners** section to `wiki/USER-GUIDE.md` (architecture, pairing a Mac mini / Linux VM over LAN or Tailscale, `citadel runner` CLI flags, config examples, security notes).

---

## 4. Quality & Safety Gates
- Keep all new files under **500** `ctree` complexity and all functions under **100**.
- Clean `bun run tsc --noEmit`, `bunx biome lint --diagnostic-level=error src/`, `bun test tests/unit/`, and `slop-gate scan --working-tree`.
- Never log runner tokens or expose them in `GET /api/runners` responses or WS broadcasts.
