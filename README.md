# The Citadel

**Deterministic Agent Orchestration System** — a lightweight TypeScript/Bun engine that compiles Standard Operating Procedures (SOPs) into auditable task graphs, isolated Git worktrees, and protocol-enforced agent runs.

---

## Features

- **Foundry (Workflow Engine):** Compiles TOML formulas (resolved via 3-tier fallback: `project/.citadel/formulas > ~/.citadel/formulas > built-in`) into dynamic **Molecules** (Directed Acyclic Graphs) with `needs`, `if`, `for`, `on_failure`, `verifier`, `triage`, `proofs`, typed `output_schema`, and Dynamic Data Piping (`{{steps.foo.output.bar}}`).
- **Two-Tier Staggered Goals & Active Phase Integration Gates:** Expands roadmaps phase by phase (`GoalRunner`), seeds `.citadel/brain/concepts/invariants.md`, appends a read-only `Phase Integration Audit` (`step:verify_phase`) to each phase, and holds the Phase Gate open for targeted remediation rounds when wiring or invariant gaps are found.
- **Process Integrity (FSM):** Enforces deterministic state transitions (`open → in_progress ⇄ needs_human → verify → review → done`) backed by Git-native JSONL **Pearls** (`prl`) and SQLite (`WorkQueue`), including automatic bounce-back if a `verify` pearl has an unclosed blocking dependency.
- **Mechanical Proof Runner & Tree-SHA Cache:** Executes required `command` proofs automatically on `submit_work`, caches clean-worktree passes in `.citadel/proof-cache.sqlite` keyed by `(HEAD^{tree}, command)` (60-minute TTL), blocks broken submissions before Gatekeeper invocation, and injects verified proof summaries into Gatekeeper prompts.
- **Bounded Architect Triage (`resolve_triage`):** Routes worker blockers (`fail_work`) and max-rejection loops to a bounded, read-only Architect Triage pass (default: 1 attempt; configurable via `autonomy.maxTriageAttempts`, `autonomy.triageRole`, or formula/step `triage`) that either reopens with concrete guidance or escalates to `needs_human` with a plain-language diagnosis.
- **Pluggable Worker Runtimes (`WorkerRuntime`):**
  - **ACP Runtime (`@agentclientprotocol/sdk`):** Connects external coding agents over JSON-RPC 2.0 `stdio` — native (**Gemini CLI**, **OpenCode**), Ollama-launched (**`ollama launch -y opencode -- acp`**), and adapter-backed (**Claude Code**, **Codex** via `@agentclientprotocol/codex-acp`) — with `session/load` resume, `session/set_config_option` model/effort overrides, `session/update` streaming, `citadel mcp-stdio` bridging, and `session/request_permission` enforcement.
  - **AI SDK Runtime:** Native Vercel AI SDK v6 loop (`openai`, `anthropic`, `ollama`) with Tool Result Offloading (>50k chars) and `inspect_result` sub-agent reasoning.
  - **Docker Sandbox Runtime:** Wraps ACP agents in ephemeral containers mounted strictly to `/workspace` for unattended `lightsOut` runs.
- **Deterministic Worktree Isolation & Parallel Slots (`WorktreeManager`):** Provisions one Git branch, one sibling worktree, and one unique local port per Molecule (`isolation = "worktree"`), plus up to `worktree.parallelSlots` (default: `3`) warm parallel slots for disjoint Goal tickets with serialized rebase + fast-forward landing and clean-checkout verification before integration.
- **Human-in-the-Loop Decisions (`ask_decision`):** Agents pause cleanly in `needs_human` with structured multiple-choice options and recommended defaults; human answers resume the session and optionally write an Architecture Decision Record (ADR).
- **Self-Learning Repo Brain (`BrainIndex` + `BrainProvider`):** Indexes `.citadel/brain/concepts/` and `.citadel/brain/decisions/` in SQLite FTS5, pins `concepts/invariants` and `concepts/architecture` ahead of ticket-matched entries, and resolves Brain files from the main repository root across all isolated worktrees.
- **Autonomy Policies & GitHub Watcher:** Glob-based `requireHumanApprovalOn` guardrails (enforced live at ACP permission boundaries) plus deterministic `GitHubWatcher` PR/CI sync that closes tasks and cleans up worktrees on merge.
- **Native Daemon API & Built-In MCP Server:** `citadel daemon` serves a Bun HTTP + WebSocket API (`/api/*`, `/ws`, multi-workspace `/api/projects`, `/api/models` discovery), optional static UI (`--static-dir`), and a Streamable HTTP Model Context Protocol (MCP) server (`POST /mcp`).

---

## Quick Start

```bash
# 1. Initialize a project
citadel init

# 2. Start the HTTP + WebSocket + MCP daemon
citadel daemon --port 4141

# 3. Create a Molecule from a formula
citadel create "Add JWT Auth" --formula feature --vars feature_name=jwt-auth
```

For terminal-only monitoring, run `citadel bridge` (Ink terminal dashboard) or `citadel start` (headless Conductor).

---

## Project Structure

```text
├─ src/
│  ├─ agents/          # WorkerAgent & EvaluatorAgent (Gatekeeper)
│  ├─ bridge/          # Ink terminal dashboard
│  ├─ config/          # Zod config schema (agents, worktree, autonomy, mcpServers)
│  ├─ core/            # Agent loop, BrainIndex (FTS5), Autonomy, Formula, Pearls, WorkQueue
│  ├─ daemon/          # Bun HTTP/WS DaemonServer & CitadelMcpHandler (/mcp)
│  ├─ runtimes/        # WorkerRuntime, AISDKRuntime, ACPRuntime, DockerSandboxRuntime
│  ├─ services/        # Evented Conductor, WorktreeManager, GitHubWatcher, WorkflowEngine, MCP
│  └─ tools/           # worker, evaluator, decision (ask_decision), inspection, shell
├─ tests/              # Unit, integration, and end-to-end test suites
└─ wiki/               # User guide and formula reference
```

---

## Build, Test, and Lint

```bash
# TypeScript type-check
bun run tsc --noEmit

# Lint
bunx biome lint .

# Unit tests
bun test tests/unit/

# Build JS distribution
bun run build

# Compile standalone native binary (used for desktop sidecar packaging)
bun build ./src/cli.ts --compile --outfile ./dist/citadel

# Integration tests (Daemon, ACP, MCP, Autonomy)
bun test tests/integration/daemon_api.test.ts tests/integration/acp_runtime.test.ts tests/integration/mcp_decision_and_github_watcher.test.ts tests/integration/autonomy_policy.test.ts
```

---

## Documentation

- **[User Guide](wiki/USER-GUIDE.md)**
- **[Formula Reference](wiki/FORMULA-REFERENCE.md)**

---

## License

MIT
