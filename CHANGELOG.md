# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.24.1] - 2026-12-31

### Fixed
- **Clean Engine Branding**: Removed remaining downstream UI references from ChatOps adapters, project bootstrap `.gitignore` / fallback Git author, changelog, and test fixtures.

## [0.24.0] - 2026-12-31

### Added
- **Bounded Architect Triage (`resolve_triage`) & Formula Syntax**: Added `autonomy.maxTriageAttempts` (default `1`) and `autonomy.triageRole` (default `"architect"`), formula-level `[triage]` (`agent`, `max_attempts`), step-level `triage = "<role>" | false` (validated by `validateFormula`), and the `resolve_triage` MCP tool. Worker blockers (`fail_work`) and max-rejection loops route once to a read-only Architect Triage turn that either reopens with concrete guidance (capped to <=2 remaining Gatekeeper attempts) or escalates to `needs_human` with a plain-language diagnosis; crashes or no-ops fall back directly to `needs_human`.
- **Phase Remediation Dismissal (`POST /api/goals/dismiss-remediation`)**: Allows human operators to dismiss remaining Phase Integration Audit remediation findings and pass the Phase Gate cleanly.
- **Unclosed-Blocker Deadlock Guard**: `Conductor.routeVerifyPearls()` now bounces any `verify` pearl whose `blocks` dependency is not `done` back to `open` instead of deadlocking Gatekeeper against `prl`.
- **Mechanical `affected_files` Existence Check**: `submit_work` verifies that declared non-glob `affected_files` exist in the worktree before transitioning to `verify`.

### Fixed
- **Gatekeeper-Before-Launch Guard**: `POST /api/goals/from-plan`, `POST /api/goals/expand-phase`, and `POST /api/goals/dismiss-remediation` now return `409 Conflict` while the source plan/audit pearl is not `done`.
- **Proof Comment Deduplication**: Removed `record_proof` from Worker ACP prompt hints and collapsed Citadel's per-proof mechanical comments in `submit_work` into a single summary Pearl comment.
- **Phase Audit Convergence & Brain Pinning**: `BrainProvider` now always pins `concepts/invariants` and `concepts/architecture` ahead of FTS5 results; `verify_phase` prompts reference `# PROJECT BRAIN` instead of a worktree path, include a Round 2+ convergence rule, use stack-agnostic wiring wording, and instruct Gatekeepers to call `approve_work` on valid `verdict: "remediate"` reports.
- **Proof Normalization, Diff Filtering & ACP Tool Inputs**: Added `normalizeTicketProofs()` supporting object maps, arrays, and Goal command fallbacks; fixed `GET /api/pearls/:id/diff` to check active parallel slots and exclude `.pearls/`; extended ACP `tool_call` input capture to `code`/`script`/`input`/`source`/`patch`/`query`/`path` and JSON fallback.

## [0.23.0] - 2026-12-29

### Added
- **Active Phase Integration Gates (`step:verify_phase`) & Remediation Slices**: `GoalRunner.expandPhase()` now appends a read-only `Phase Integration Audit` depending on each phase's leaf tickets, checking end-to-end wiring into production entrypoints, `.citadel/brain/concepts/invariants.md`, companion docs/schemas, and phase exit criteria. Failing audits emit 1–3 targeted remediation tickets that hold the `Phase Gate` open (`phase:awaiting-remediation`) and re-verify on completion.
- **Persistent Project Invariants (`invariants.md`)**: `POST /api/goals/from-plan` seeds `.citadel/brain/concepts/invariants.md` alongside `architecture.md` so every phase inherits cross-cutting invariants.
- **Clean-Checkout Integration Gate**: Added `WorktreeManager.verifyBranchInCleanCheckout()` (running `setupCommand` when configured) and wired it into `land_worktree` to catch worktree-only untracked dependency leaks before landing onto `main`.
- **Standalone Quick Task Auto-Land**: Added `autoLand` support on `POST /api/pearls` and automatic fast-forward landing on `approve_work`.
- **Multi-Rejection Full-Contract Reminder**: Injects a full-contract re-check reminder into the Gatekeeper prompt when `rejection_count >= 2`.

## [0.22.3] - 2026-12-29

### Added
- **Mechanical Proof Runner & Tree-SHA Cache**: Added `ProofCache` (`.citadel/proof-cache.sqlite`) and `getCleanTreeSha()` to execute required command proofs mechanically on `submit_work`, cache passing results by `(HEAD^{tree}, command)` on clean worktrees (60-minute TTL, `cacheable: false` opt-out), reject broken submissions back to the Worker before waking the Gatekeeper, and surface Citadel-verified proofs to the Gatekeeper so it skips redundant re-runs.

## [0.22.2] - 2026-12-29

### Added
- **Parallel Warm Worktree Slots & Disjoint-File Scheduler**: Added `WorktreeSlotPool` (`worktree.parallelSlots`, default `3`), `canRunInParallelWith()` disjoint `affected_files` / root-manifest scheduling in `Conductor`, and serialized rebase + fast-forward landing on `approve_work` (preserving gitignored build caches like Rust `target/` and `node_modules/` across waves).
- **Authoritative Human Decisions & Follow-Ups in Prompts**: Added `formatHumanDecisionsSection()` and `formatHumanFollowUpsSection()` in `Conductor`, injecting recorded human decisions and follow-up waivers into both Worker and Gatekeeper prompts (and storing `question` / `option_label` on new decision resolutions).

### Fixed
- **Gatekeeper Project Brain & Worktree Resolution**: Wired `instructionService.buildPrompt()` into the ACP Gatekeeper `runtime.execute()` call and updated `BrainProvider` and `resolveInstructionFile()` to resolve `.citadel/brain/` and `.citadel/instructions/` from `projectRoot` before `workspacePath`.
- **Brain Signal-to-Noise**: Made Gatekeeper auto-drafted lesson candidates opt-in (`autonomy.autoDraftGatekeeperLessons`, default `false`), skipped ADR creation on operational escalations (`retry`, `approve`, `stuck_sweeper`, `worker_failed`, `Integration of branch`), sorted Brain Decisions newest-first, and avoided same-day decision filename overwrites.
- **`fail_work` Escalation & `land_worktree` Lifecycle**: Updated `fail_work` to escalate cleanly to `needs_human` with a `worker_failed` Decision Card and pause the active ACP turn; fixed `land_worktree` to honor prior `approve_land` / `keep_branch` decisions, pause on escalation, and transition `in_progress -> verify -> done` on local landing.
- **Greenfield Init Commit Ordering**: Split `ensureGitRepo()` from `ensureInitialCommit()` in `POST /api/projects/:id/init` so fresh repos include `.gitignore`, `AGENTS.md`, `.citadel/config.json`, `.pearls/`, and `SPEC.md` in the initial commit while ignoring `.citadel/**/*.sqlite*`.

## [0.22.1] - 2026-12-28

### Added
- **Cache-Aware Multi-Step Cost Estimation**: Added `cachedInputTokens` and `cachedInputPerMillion` to `cost-estimator` (defaulting to a 90% prompt-cache discount) and per-step delta accumulation in `ACPRuntime` when ACP servers only report context occupancy (`used`).
- **Up-to-Date Model Pricing Table**: Updated `MODEL_PRICING_RULES` with current published list and cached-input rates for OpenAI GPT-6 (`luna`, `terra`, `sol`, `astra`), GPT-5.4, Anthropic Claude Fable (`5.2`) and Claude `4.5`/`4.6` (`opus`, `sonnet`, `haiku`), and Google Gemini 4 (`carbon`, `neon`, `helium`/`hydrogen`) and Gemini 3/2.5.

### Changed
- **Higher Default Rejection Cap**: Raised default `autonomy.maxRejections` from `2` to `4` (`5` for `trusted-local`) so workers can resolve Gatekeeper feedback before escalating to `needs_human`.

### Fixed
- **Verify-Window Worktree Race**: Extended `Conductor.routeReadyPearls()` to treat pearls in `in_progress` or `verify` as holding their shared worktree lock, preventing a second worker from mutating the worktree while Gatekeeper is verifying a submission.

## [0.22.0] - 2026-12-27

### Added
- **Two-Tier Staggered Phase Roadmaps**: Added `GoalRunner.createStaggeredGoal()` and `expandPhase()`, `POST /api/goals/from-plan` roadmap compilation (`phases[]`), `POST /api/goals/expand-phase`, `phase:awaiting-expansion` gate guards, and nested Goal progress rollups in `listGoals()`.
- **End-to-End Reasoning Effort (`low | medium | high | xhigh`)**: Wired `effort` through config schema, `Conductor`, `ACPRuntime` (`-c model_reasoning_effort` + `reasoning_effort`/`effort` config option), `RunnerClient`, and telemetry.
- **Per-Worktree Serialization Lock**: Serialized concurrent mutating tickets per shared worktree (`activeWorktreeLocks` + queue check) while keeping parallelism across distinct Goals.
- **PATH-First ACP Binary Resolution**: `codex` and `claude-code` presets prefer local `codex-acp` / `claude-agent-acp` binaries on `PATH` before falling back to `npx -y ...@latest`.

### Fixed
- **`ask_decision` Auto-Pause & `needs_human` Guard**: `Conductor.pauseRunForDecision()` cancels the active ACP turn cleanly after `ask_decision`, and `fail_work`/`submit_work` refuse to overwrite an active `needs_human` pearl.
- **ACP Continuation Loop & Fresh Retries**: Replaced blind ACP auto-submit with bounded continuation nudges, cleared stale ACP sessions on rejection/retry/reset, and ignored untracked build directories (`target/`, `node_modules/`, etc.) in `validateSubmissionEvidence()`.
- **Command-Aware Proof Matching**: `approve_work` now satisfies required proofs by exact label or matching command substring, and Gatekeeper prompts list exact required proof labels.
- **Project Init & Resilient Health Checks**: `POST /api/projects/:id/init` unloads stale workspace contexts before switching, ensures `.gitignore` + initial Git commit, and `/api/health` / `/api/worktrees` degrade cleanly on SQLite I/O errors.

## [0.21.0] - 2026-12-26

### Added
- **GoalRunner DAG Validation & Shared Worktrees**: Extended `GoalTicketSpec` (`description`, `assignee`, `labels`, `priority`, `proofs`, `affectedFiles`) and `CreateGoalRequest` (`isolation: "worktree" | "none"`, `autonomyPreset`, `appendIntegrateStep`), added `validateGoalDag()` cycle/reference checks, and wired `WorktreeManager` into `GoalRunner` across daemon, workspace manager, and MCP `create_goal`.
- **Deterministic Plan-to-Goal Compilation (`POST /api/goals/from-plan`)**: Compiles structured architect plan output directly into a parallel Goal DAG with optional `.citadel/brain/concepts/architecture.md` and `AGENTS.md` stack command seeding, plus a default on-demand read-only `architect` role in starter/onboarding configs.

## [0.20.0] - 2026-12-26

### Added
- **Compounding Brain Lesson Candidates (O4)**: Extended `BrainIndex` with isolated `.citadel/brain/lessons/` candidates (`recordLessonCandidate`, `listLessons`, `promoteLesson`, `dismissLesson`), full YAML frontmatter provenance indexing (`meta`, `status`, `pearlId`, `date`, `promotedAt`, `raw`), automatic candidate drafting on `approve_work` after a prior Gatekeeper rejection, and `POST /api/brain/lessons`, `POST /api/brain/lessons/:slug/promote`, `DELETE /api/brain/lessons/:slug`.
- **Inbound Event & Schedule Triggers (O6)**: Added `triggers` config schema, `TriggerManager` (5-field cron matcher, per-minute deduplication, HMAC-SHA256 webhook verification, `varsTemplate` interpolation, `autonomyPreset` stamping, firing history), and `GET /api/triggers`, `POST /api/triggers/webhook/:source`, `POST /api/triggers/schedules/:id/run`.

## [0.19.0] - 2026-12-26

### Added
- **First-Run Onboarding & Smoke-Test API (O3)**: Enhanced `POST /api/projects/:id/init` with optional `{ agentPreset, model, autonomyPreset, worktreeEnabled }` scaffolding (`.pearls/`, `.citadel/config.json`, `AGENTS.md`) and added `POST /api/onboarding/smoke-test` returning deterministic preflight checks (`git`, `pearls`, `config`, `worktree`, `runtime`).

### Fixed
- **Standalone Binary Packaging**: Switched `src/cli.ts` to statically import `package.json` so `bun build --compile` produces a self-contained native `citadel` sidecar binary without `/$bunfs/package.json` errors.

## [0.18.0] - 2026-12-25

### Added
- **Worktree Integration & PR Pipeline (O1)**: Added mechanical worktree integration (`getIntegrationStatus`, `rebaseOntoBase`, `landLocal` with `ff-only`/`squash` + cleanup, `openPullRequest`), `GET /api/worktrees/:moleculeId/status`, `POST /api/worktrees/:moleculeId/integrate` (with optional post-rebase command proof re-run), `integrate_worktree` MCP tool (autonomy-fence & conflict escalation via `needs_human`), `submit_work` `pr_url` → `review` transition, and default on-demand `integrator` role in `citadel init`.
- **Cost/Token Rollups & Budget Fences (O2)**: Added `cost-estimator` pricing table, durable `run_usage` table in `.citadel/activity.sqlite` (`recordRunUsage`, `getUsageRollup`, `getUsageGrouped`), `GET /api/metrics/cost`, per-pearl/molecule `cost` on `GET /api/pearls/:id`, `costByWorkspace` in `get_factory_status`, and optional `autonomy.maxCostUsdPerTicket` / `maxCostUsdPerMolecule` / `maxTokensPerMolecule` fences that escalate to `needs_human`.

## [0.17.0] - 2026-12-23

### Added
- **Runtime Observability & FTS5 Activity Store (P1.1)**: Added normalized runtime states (`starting`, `working`, `idle`, `waiting_permission`, `waiting_decision`, `rate_limited`, `disconnected`, `stale`), structured token/context/cost/rate-limit telemetry (`runtime:state` WS events), durable redacted `.citadel/activity.sqlite` with SQLite FTS5 (`GET /api/pearls/:id/activity?q=&kind=`), and extended `/api/health` ACP preset & auth diagnostics.
- **Pluggable ChatOps & Needs-You Routing (P1.2)**: Added `ChatOpsManager` with zero-NAT bidirectional `TelegramAdapter` (`getUpdates` long-polling + inline buttons + `/reply`), `SlackAdapter` (Incoming Webhook or Bot Token + Socket Mode outbound WS), `WebhookAdapter` (HMAC-SHA256 signed), `POST /api/chatops/test`, and signed `POST /api/chatops/callback` routing through canonical decision resolution.
- **Named Autonomy Presets & Effective Policy (P1.3)**: Added `AUTONOMY_PRESETS` (`strict-review`, `trusted-local`, `lights-out-safe`, `remote-worker-sandboxed`), `resolveEffectiveAutonomyPolicy()` with per-ticket `autonomy_preset` override support, and `effectivePolicy` on `GET /api/pearls/:id`.

## [0.16.0] - 2026-12-23

### Added
- **Durable Queue Leases & Ownership Controls (P0.1)**: Added `lease_expires_at`, `wake_at`, and `blocked_reason` to `WorkQueue`, automatic `expireStaleLeases()` sweep in `Conductor`, and `POST /api/pearls/:id/{reassign,wake,requeue}` endpoints with full Pearl audit trail.
- **Stuck-Work Sweeper with Bounded Escalation (P0.2)**: Added `StuckWorkSweeper` (`classifyPearlHealth` + bounded `maxStaleRecoveries` auto-requeue → `needs_human` Decision Card escalation) and `autonomy.staleHeartbeatSeconds` / `autonomy.maxStaleRecoveries` config options.
- **Session Continuity & Handover Recap (P0.3)**: Added `WorkQueue.clearSession()`, `session` metadata in `GET /api/pearls/:id`, `POST /api/pearls/:id/resume`, and `POST /api/pearls/:id/handover` (compiles deterministic recap from recent audit comments, worktree `git log`/`git status`, and operator note, injected into fresh worker prompts).
- **First-Class Proof & Acceptance Artifacts (P0.4)**: Added `proofs` contract on `FormulaStepSchema`, `record_proof` MCP tool, Gatekeeper required-proof enforcement in `approve_work`/`approve_ticket`, and `POST /api/pearls/:id/proof` + `POST /api/pearls/:id/proofs/run` endpoints.
- **Safe Worktree Pruning**: Added `WorktreeManager.isMergedAndClean()`, `cleanupIfMerged()`, `pruneMerged()`, and `DELETE /api/worktrees/:moleculeId` + `POST /api/worktrees/prune` routes.

## [0.15.0] - 2026-12-23

### Added
- **Remote Runners**: Added `RunnerHub` (`/ws/runner`, SHA-256 hashed `~/.citadel/runners.json` token store, capability/tag selection, 15s heartbeat sweep), `GET/POST/DELETE /api/runners/*` + HTTP `git bundle` transfer routes, `RemoteWorkerRuntime` (`runtime: "remote"`), and `citadel runner` CLI client.

## [0.14.1] - 2026-12-22

### Added
- **ACP Gatekeeper Runtime**: Gatekeeper pools now honor `runtime: "acp"` (and `"docker-sandbox"`), enabling full-BYOS workflows (e.g. Codex / Claude Code / OpenCode) for both workers and verifiers with zero direct API keys required.
- **MCP Completion & Verification Tools**: Added `fail_work`, `approve_work`, and `reject_work` (with `maxRejections` → `needs_human` escalation) to the built-in `/mcp` server.
- **Concise ACP Telemetry**: Formatted `config_option_update`, `usage_update`, `session_info_update`, and `plan` frames into concise one-line progress updates instead of raw JSON payloads.

### Fixed
- **MCP Streamable HTTP Compliance (`2025-03-26`)**: `/mcp` now returns `Mcp-Session-Id` on `initialize`, `202 Accepted` on JSON-RPC notifications, `405` on `GET`, and `204` on `DELETE`, enabling strict `@modelcontextprotocol/sdk` clients (such as OpenCode) to load Citadel's full tool manifest.
- **Codex Worktree Sandbox Mode**: `ACPRuntime` now sets `codex-acp` session mode by role capability (`read-only` for `readOnly` roles, `agent-full-access` for writable roles) so `git commit` works cleanly inside Git worktrees.
- **Hook Settlement & Gatekeeper Events**: Added `Hook.onSettled` so `ticket:completed` / `ticket:failed` emit strictly *after* SQLite queue updates commit, added Gatekeeper `ticket:started` / `pearl:updated` events, and prevented infinite `evaluator-error` spin loops.
- **MCP `submit_work` Race Guard**: Allowed `submit_work` to step `open → in_progress → verify` when a reset/recovery race moved status back to `open`.
- **Codebase Complexity & Dynamic Roles**: Refactored `CoreAgent.run`, `DaemonServer.handleApi` (split into `src/daemon/routes/`), `Conductor.cycleRouter`, and `jsonSchemaToZod` so every file in `src/` is under 500 complexity and zero functions exceed 100; replaced hardcoded role lists in `BuiltinProvider` and `delegate_task` with `isGatekeeperRole()`.

## [0.14.0] - 2026-12-22

### Added
- **Dynamic Agent Roles & Specialized Verifiers**: Added `kind` (`"worker" | "gatekeeper"`) and `readOnly` (`boolean`) to `agents.<role>` in `.citadel/config.json`, plus `verifier` on formula steps (`context.verifier`). `Conductor` now spawns, routes, and scales dedicated pools for every configured gatekeeper role, and `readOnly` worker roles omit write/edit/shell tools.
- **Developer Comfort CLI**:
  - `citadel doctor`: Preflight checks for Git, `prl`, `.citadel/config.json` (including unresolved `${ENV_VAR}` placeholders), local ACP CLIs, Ollama reachability, and `gh auth`.
  - **Smart `citadel init`**: Auto-detects local ACP CLIs, API keys, or Ollama models to scaffold a ready-to-run `.citadel/config.json`.
  - `citadel watch [pearlId]`: Live WebSocket stream of FSM transitions, agent updates, and `needs_human` alerts.
  - `citadel decide <pearlId>`: Resolve `needs_human` decisions directly from the CLI.
  - `citadel formula list` & `citadel formula validate [name]`: Validate formula DAGs for duplicate step IDs, broken `needs`/`on_failure` refs, dependency cycles, and unconfigured roles.
- **Documentation**: Expanded `wiki/USER-GUIDE.md` with `GitHubWatcher`, `needs_human` decisions, role/tag instructions, `AGENTS.md` frontmatter, ACP presets, multi-workspace management, and custom roles.

### Fixed
- **Zombie Ticket Cleanup**: Generalized `verify` zombie-ticket detection in `Conductor` to clean up stuck tickets from any non-gatekeeper worker role, not just `"worker"`.

## [0.13.0] - 2026-12-22

### Added
- **Native Daemon API & Built-In MCP Server**: `citadel daemon` serves a Bun HTTP/WebSocket API (`/api/*`, `/ws`, multi-workspace `/api/projects`, `/api/config`, `/api/models`), optional static UI (`--static-dir`), and a Streamable HTTP MCP server (`POST /mcp`) plus `citadel mcp-stdio` bridge.
- **Unified Pluggable Runtimes (`WorkerRuntime`)**:
  - `ACPRuntime` (`@agentclientprotocol/sdk`) supporting `claude-code`, `codex` (`@agentclientprotocol/codex-acp`), `gemini`, `opencode`, and `ollama-opencode` (`ollama launch -y opencode -- acp`), with `session/load` resume, `session/set_config_option` model/effort overrides, and `session/request_permission` fences.
  - Upgraded `AISDKRuntime` with built-in worktree-scoped FS & search tools (`read_file`, `write_file`, `edit_file`, `list_files`, `grep_search`), live `onUpdate` streaming, `AbortSignal`, and `.citadel/sessions/` resume.
  - `DockerSandboxRuntime` for ephemeral worktree-confined `lightsOut` execution.
- **Worktrees, Goals, Brain & Autonomy Fences**: `WorktreeManager`, `GitHubWatcher`, `GoalRunner`, SQLite FTS5 `BrainIndex` (`.citadel/brain/`), `ask_decision` / `needs_human` FSM, diff-size fences (`maxFilesChanged`, `maxLinesChanged`), and Gatekeeper rejection-loop escalation (`maxRejections`).
- **3-Tier Resolution & JSON Config**: Migrated configuration to `.citadel/config.json` with `${ENV_VAR}` interpolation, unified `agents.<role>` pool/retry settings, and 3-tier fallback for both formulas and instructions (`project > ~/.citadel > built-in`).
- **Open-Source Readiness**: Added MIT `LICENSE`, GitHub Actions CI (`tsc`, `biome`, `bun test`, `slop-gate`), and rewritten `wiki/USER-GUIDE.md`.

### Fixed
- **Multi-Worker Concurrency Hardening**: Prevented `WorkerPool` from starting workers before `Conductor.start()` or killing busy workers during scale-down, enabled SQLite `WAL` + `busy_timeout`, deduplicated active `(pearl_id, target_role)` queue enqueues, and serialized mutating `prl` CLI calls via an in-process write mutex.
- **Worktree Isolation in `run_command`**: Fixed `toolContext` parameter alignment so shell commands execute inside `workspacePath` and respect `AbortSignal`.

## [0.9.0] - 2026-04-10

### Added
- **Tool Result Offloading**: Automatically offload industrial-scale tool outputs (>50k chars) to disk.
- **Sub-Agent Reasoning (`inspect_result`)**: Use non-autonomous reasoning agents to analyze offloaded data without bloating the main context window.
- **Deep Dependency Injection**: Fully refactored core orchestration (`Conductor`, `InstructionService`, `MCPResourceProvider`) to use constructor injection, eliminating race conditions in parallel environments.

### Fixed
- **Parallel Test Stability**: Resolved deep-seated race conditions in global singleton management.
- **Schema Compliance**: Updated core agents and test configs to match the latest configuration schema.

## [0.5.0] - 2026-02-07

### Added
- **Migration to Pearls**: Successfully migrated the iteration engine from `pearls` (`bd`) to `pearls` (`prl`).
  - Improved data stability with JSONL-only storage (`issues.jsonl`).
  - Simplified CLI interaction by removing daemon dependency and complex sync logic.
  - Adopted P0-P4 priority system and native Pearls status flow.
  - Native support for Pearls comments and link-based dependencies.
- **Improved Performance**: Reduced latency in task transitions by moving to direct file-based state management.

## [0.4.5] - 2026-02-06

### Added
- **Automatic MCP Resource Injection**:
  - Implemented `MCPResourceProvider` to automatically inject contextual data from MCP servers into agent prompts.
  - Added support for resource declaration in `citadel.config.ts`, workflow formulas (.toml), and dynamic pearl context.
  - Extended `MCPService` with full resource reading capabilities including binary content filtering.
  - Integrated resource injection into the `InstructionService` pipeline.

### Fixed
- **Test Suite Stability**: Resolved test regressions and flakiness caused by global state leakage in `CoreAgent`.
- **CoreAgent Refactor**: Implemented Dependency Injection for `PearlsClient` in `CoreAgent` to isolate tests from the global singleton.
- **E2E Testing**: Fixed `bd doctor` mock in E2E tests to bypass git working tree checks.
- **Conductor Tests**: Added missing mocks (`getLatestTicket`) to fix TypeErrors in Conductor integration tests.

## [0.4.3] - 2026-02-06

### Fixed
- **Critical Crash Fix**: Enforced `--no-db` mode for all `bd` logic to prevent "Split Stack Overflow" crashes in the underlying Go SQLite driver. This eliminates potential database corruption during high-load state transitions.
- **Robustness**: `bd` interactions now rely exclusively on `issues.jsonl` (JSONL-only mode), ensuring stability across all environments.

## [0.4.2] - 2026-02-06

### Added
- **Token Usage Counting**:
  - `CoreAgent` now tracks input, output, and total tokens across all LLM steps in a task execution.
  - Automatically posts a summary comment to the associated Pearl via the `bd` CLI upon task completion.

## [0.4.1] - 2026-02-06

### Added
- **Context Management Strategy**: Implemented configurable limits for agent history and message sizes to prevent context window overflow and reduce costs.
  - Added `context` configuration object to `citadel.config.ts`.
  - **History Pruning**: `CoreAgent` now automatically prunes message history exceeding `maxHistoryMessages` (default: 20/30) while intelligently preserving the system prompt and tool-call/result pairs.
  - **Output Truncation**: Large tool outputs are now truncated if they exceed `maxToolResponseSize` (default: 50k/100k chars), preventing agents from choking on massive file reads or command outputs.
  - **Message Size Safety**: Added safeguards against excessively large single messages.

## [0.4.0] - 2026-02-06

### Added
- **Dynamic Tool Injection Architecture**: 
  - Refactored `CoreAgent` and role-specific agents to use factory-based tool creation with injected `AgentContext`.
  - Tools now implicitly handle mandatory parameters like `pearlId` and `parentPearlId`, significantly reducing LLM cognitive load and omission errors.
  - Implemented async dynamic tool loading to support formula-defined output schemas.
- **Project Health Sweep**:
  - Achieved a perfectly clean Biome lint report across the entire codebase.
  - Hardened type safety by eliminating `any` usage in `WorkerPool` and `CoreAgent`.
  - Standardized modern Node.js imports and role-specific tool consolidation.

### Improved
- **AI SDK v6 Alignment**: Migrated all tool definitions and registration logic to the new `inputSchema` pattern required by AI SDK 6.0.
- **Instruction Precision**: Audited and updated all system prompts and instruction templates to remove stale requirements for agents to provide `pearlId` manually.

## [0.3.2] - 2026-02-06

### Added
- Stricter filesystem operations filtering

## [0.3.1] - 2026-02-06

### Added
- **Retry on Crash**: Added retry logic for `` tool to automatically retry the command if it crashes.




## [0.1.35] - 2026-02-04

### Improved
- **Pearls and Git Integration**: 
  - Implemented auto-synchronization for the Pearls database to handle staleness after Git operations.
  - Added proactive sync in `WorkerAgent` and `EvaluatorAgent` after `run_command` executes `git` commands.
  - Added automated recovery in `PearlsClient` to catch staleness errors and performing auto-sync before retrying.

## [0.1.21] - 2026-01-31

### Fixed
- **Conductor Hook Dependency Injection (Critical)**: Fixed a bug where `WorkerPool` and `GatekeeperPool` hooks were falling back to the global singleton `WorkQueue` instead of using the isolated queue instance passed to `Conductor`. This caused test failures (`claim is not a function`) and prevented proper multi-queue isolation.
- **Robust Error Handling**: Added null checks for `pearl` access in `Conductor`'s error handling block to prevent secondary crashes during failure recovery.
- **Output Capture**: Ensuring `Conductor` hooks return the agent's execution result so it gets persisted to the queue ticket output, fixing data flow to Gatekeepers.

## [0.1.22] - 2026-01-31

### Fixed
- **Submit Work Schema Regression**: Fixed an issue where agents providing structured output without a top-level summary were failing validation. `submit_work` now robustly extracts summaries from `output.summary`, `output.analysis`, or generates a fallback summary from keys.

## [0.1.23] - 2026-01-31

### Fixed
- **Output Persistence Bug**: Fixed a critical "double-complete" race condition where agent tools (like `submit_work`) would save structured JSON, but the task runner would later overwrite it with a narration string. `WorkQueue.complete()` and `fail()` are now idempotent.

## [0.1.24] - 2026-01-31

### Changed
- **Documentation Update**: Fully synchronized `docs/CITADEL-FSM.md` with the latest FSM implementation, including new rejection transitions, recovery labels, and the v0.1.23 Persistence Guard details.

## [0.1.20] - 2026-01-31

### Fixed
- **Persistence Overwrite Bug (Critical)**: Fixed a bug in `WorkQueue.complete()` where the standard Hook cleanup logic (which calls `complete` with no output) was unconditionally overwriting the existing output with `null`. Modified `complete()` to conditionally update the output field only if a non-null value is provided, ensuring that the WorkerAgent's submission is preserved.

## [0.1.19] - 2026-01-31

### Fixed
- **Gatekeeper Null Context (Critical)**: Fixed a bug where the Gatekeeper received `null` as `submitted_work` because it was reading from the active verification ticket instead of the completed worker ticket. The Conductor now explicitly fetches the latest completed output from the Queue, ensuring proper context for verification.

## [0.1.18] - 2026-01-31

### Improved
- **Submission Feedback**: The `submit_work` tool now returns an explicit `"message": "Work submitted successfully."` in its JSON response. This provides clearer feedback to agents (especially after auto-extraction), preventing confusion and unnecessary retries.

## [0.1.17] - 2026-01-31

### Fixed
- **Crash Loop Recovery**: Enhanced submission idempotency to handle "Partial Failure" states. If a workspace Ticket is marked completed but the Pearl state update fails (leaving it `in_progress`), the Worker now automatically detects this inconsistency, forces the Pearl transition to `verify`, and returns success instead of crashing with "No active ticket".

## [0.1.16] - 2026-01-31

### Fixed
- **Submission Idempotency**: Fixed a regression in v0.1.15 where agents crashed with "No active ticket" when retrying `submit_work` after an auto-extracted submission. `submit_work` now idempotently returns success if the pearl is already in `verify` or `done` states.

## [0.1.15] - 2026-01-31

### Fixed
- **Agent Summary Conflation**: Relaxed `submit_work` schema to make `summary` optional and implemented smart extraction logic in `WorkerAgent`. This fixes a common issue where agents placed the `summary` inside the structured `output` object, causing validation failures.

## [0.1.14] - 2026-01-31

### Fixed
- **Evaluator State & Validation Fixes**:
  - Relaxed FSM to allow `verify` -> `open` transitions, enabling Gatekeepers to reject work back to the pool.
  - Updated validation logic to skip strict `acceptance_test` checks for tasks marked `failed`, enabling Gatekeepers to fail work (terminal failure).
  - Updated Evaluator system prompt to strictly enforce providing a `reason` when rejecting work.
  - Added new integration tests (`tests/integration/evaluator_state.test.ts`) covering these edge cases.


## [0.1.13] - 2026-01-31
### Fixed
- Fixed critical race condition in Conductor where dependent tasks were routed before their blockers were complete. Added "Double Check" validation logic to `cycleRouter`.
- Fixed test leakage in integration tests by replacing global `mock.module` with prototype patching in `conductor_race.test.ts`.

## [0.1.12] - 2026-01-31

### Fixed
- **Summary Validation Fix**: Addressed an issue where agents (especially in planning mode) misplaced the `summary` field inside the structured `output` object.
  - Made `summary` optional in `submit_work` schema to prevent immediate validation failure.
  - Added auto-extraction logic in `WorkerAgent` to recover the summary from `output.summary` if missing at the top level.
  - Improves robustness against common agent "envelope conflation" errors.

## [0.1.11] - 2026-01-30

### Fixed
- **Persistent Schema Validation Fix**: Fixed issue where dynamic schema validation in `run()` defaulted to `z.string()` when no formula was present, blocking structured output even with the v0.1.10 fix.
  - Updated default `outputSchema` in `WorkerAgent.run()` to `z.record(z.string(), z.unknown())` to explicitly allow structured objects by default.
  - Ensures backward compatibility for agents not using formula-enforced schemas.

## [0.1.10] - 2026-01-30

### Fixed
- **Planning Workflow Schema Fix**: Fixed critical bug where `submit_work` tool rejected structured JSON output from planning steps
  - Updated initial schema to accept both strings and objects: `z.union([z.string(), z.record(z.unknown())])`
  - Planning workflows can now submit structured output with `affected_files`, `analysis`, and `steps`
  - Preserves backward compatibility with string outputs and dynamic schema enforcement

## [0.1.9] - 2026-01-29

### Fixed
- **Critical Deadlock Fix**: Resolved a system deadlock caused by agent parameter omission and premature state transitions:
  - `handleSubmitWork` now validates ticket existence and saves output **before** transitioning to `verify` status
  - `reject_work` now resets pearl to `open` (with `rejected` label) instead of `in_progress`, preventing orphaned pearls
  - Added stuck pearl recovery to Router: automatically resets `in_progress` pearls with no active ticket
  - Added `REQUIRED` hints to mandatory tool parameters to reduce LLM omission

### Changed
- Updated `docs/CITADEL-FSM.md` to reflect new rejection behavior, stuck pearl recovery, and new labels

## [0.1.8] - 2026-01-29

### Fixed
- **Gatekeeper Awareness**: The EvaluatorAgent now receives the Worker's submitted output (`submitted_work`) in its context. Updated the Evaluator's system prompt to correctly handle planning tasks, reducing false rejections for non-filesystem work.

## [0.1.7] - 2026-01-29

### Fixed
- **Tool Tolerance**: Improved `report_progress` tool in `WorkerAgent` to be more tolerant of missing parameters. It now accepts `reasoning` as a fallback for `message` and supports extra parameters without failing validation.

## [0.1.6] - 2026-01-29

### Fixed
- **Docker Compatibility**: Added `--sandbox` flag to all pearls commands to enable direct mode operation without daemon dependency. Fixes Unix socket permission errors in Docker containers that prevented Citadel from running.

## [0.1.5] - 2026-01-29

### Fixed
- **Router Queue Assignment**: Removed default value from `queue` parameter in `enqueue_task` to prevent infinite loops where verify pearls were incorrectly routed to worker queue instead of gatekeeper queue.

### Added
- **Smart Tool Name Matching**: Agents can now call tools by suffix (e.g., `list_skills` instead of `mcp_list_skills`). Auto-resolves if exactly one match is found and name is >= 5 characters.

## [0.1.4] - 2026-01-29

### Fixed
- **Conductor Resilience**: Implemented exponential backoff for the main router loop to prevent log flooding and CPU spikes during infrastructure outages (e.g., database synchronization errors).
- **Environment Validation**: Added a startup check (`bd doctor`) to ensure the Conductor only starts when the `pearls` database is in a healthy state.

## [0.1.3] - 2026-01-29

### Fixed
- **Zombie Task Prevention**: Added error handling and state recovery to worker and gatekeeper hooks. If an agent exits without calling a terminal tool (`submit_work`, `approve_work`, `reject_work`), the pearl is automatically returned to an actionable state with appropriate labels (`agent-incomplete`, `agent-error`, `evaluator-incomplete`, `evaluator-error`) for retry. This prevents tasks from getting permanently stuck in `in_progress` or `verify` states.

## [0.1.2] - 2026-01-29

### Fixed
- **Dependency-Aware Task Routing**: The Conductor now uses `pearlsClient.ready()` instead of `list('open')` to ensure only pearls with satisfied dependencies (all blockers closed) are routed to workers. This prevents wasting resources on tasks that cannot proceed due to missing dependencies.
- **Recovery Logic**: Re-added recovery pearl handling to correctly skip recovery tasks when their dependencies succeed.

## [0.1.1] - 2026-01-29

### Added
- **Parameter Auto-Injection**: Citadel now automatically injects mandatory parameters like `pearlId` and `parentPearlId` from the agent's context into tool calls if they are missing. This significantly improves reliability for weaker local models (e.g., 20B class models) that sometimes fail to extract context into tool arguments.

## [0.1.0] - 2026-01-28

### Fixed
- **CRITICAL: Tool Execution Context Shadowing**: Fixed a major bug where `AgentContext` (including `pearlId`) was being ignored during tool execution. This now correctly passes the agent's run-time context to all tools, enabling `enqueue_task`, `submit_work`, and `report_progress` to function correctly without explicit `pearlId` parameters.
- **WorkerAgent Typo**: Fixed a minor syntax typo in the `run_command` handler.

## [0.0.9] - 2026-01-28

### Improved
- **Tool Parameter Tolerance**: Made tools more forgiving of LLM variations:
  - `run_command` now accepts both `command` (string) and `cmd` (string or array), automatically converting arrays to space-separated strings
  - `run_command` uses `.passthrough()` to allow extra parameters like `timeout` that LLMs might add
  - `enqueue_task` now makes `pearlId` optional, falling back to context if not provided
  - Reduces wasted API calls from agents learning tool schemas through trial and error

## [0.0.8] - 2026-01-28

### Fixed
- **Bug #1 - Invalid State Transition**: Fixed the Conductor to properly move pearls to `in_progress` status when workers **start** processing tasks, not when they finish. This prevents the invalid `open` → `verify` transition that was occurring in `submit_work`.
- **Bug #2 - Output Schema Mismatch**: Updated `submit_work` to accept both string and object types for the `output` parameter, allowing agents to submit structured data naturally without manual stringification.
- **Bug #3 - Tool Schema Ambiguity**: Improved `run_command` tool description to explicitly clarify that `command` must be a single string, not an array, reducing agent confusion and wasted API calls.

## [0.0.7] - 2026-01-28

### Fixed
- **JSON Schema Validation Error (Complete Fix)**: Fixed the root cause in `jsonSchemaToZod` function that was converting empty JSON Schema objects to `z.record()`, which generates invalid schemas. Now uses `z.object({}).passthrough()` for dynamic objects. This resolves production errors when using workflow formulas with output schemas.
- **RouterAgent Schema**: Also fixed `instantiate_formula` tool's `variables` parameter (from v0.0.6).

## [0.0.6] - 2026-01-28

### Fixed
- **JSON Schema Validation Error**: Fixed RouterAgent's `instantiate_formula` tool generating invalid JSON schemas. Replaced `z.record()` with `z.object({}).passthrough()` to properly support dynamic variable objects in workflow formulas.

## [0.0.5] - 2026-01-28

### Added
- **100% WorkerAgent Test Coverage**: Achieved full line and function coverage for `src/agents/worker.ts`.
- **Agent Dependency Injection**: Refactored `CoreAgent`, `WorkerAgent`, and `EvaluatorAgent` to support `LanguageModel` injection, eliminating reliance on global mocks.

### Changed
- **Test Suite Modernization**: Removed all cache-busting hacks (`?t=...`) and broad module mocks to unify coverage reporting and improve test reliability.
- **Lint & Type Safety**: Resolved all `any` warnings in agent constructors and optimized import styles (`import type`).

### Fixed
- **Coverage Shadowing**: Fixed issues where global mocks were interfering with coverage tracking across different test files.
- **LLM Mocking Stability**: Implemented role-validated LLM mocks in integration tests to prevent unauthorized API calls during testing.

## [0.0.4] - 2026-01-28

### Added
- **100% Biome Lint Compliance**: Achieved full compliance across `src/` directory, resolving 18 warnings without ignore comments.
- **Strict Tool Validation**: `CoreAgent` now performs explicit Zod schema validation on all tool inputs.
- **Improved Test Isolation**: Switched to dynamic imports for `WorkerAgent` in integration tests to prevent singleton leakage.

### Fixed
- **enqueue_task Constraint Failure**: Resolved `NOT NULL` constraint errors by providing default values in `WorkQueue` and marking `RouterAgent` parameters as optional.
- **Build Compilation Errors**: Fixed several TypeScript "possibly undefined" and type mismatch errors in core logic and tests.
- **AI Mocking**: Repaired incomplete `ai` module mocks in unit tests.

## [0.0.3] - 2026-01-28

### Added
- **Dynamic Data Piping (DDP)**: Enabled structured data flow between workflow steps using `{{steps.ID.output.KEY}}` syntax.
- **Dynamic Schema Enforcement**: Worker Agents now rigidly enforce Formula-defined `output_schema` using Zod validation.
- **Context Preservation**: Pearls now support a structured `context` property persisted in description frontmatter.
- **Data Piper Service**: Just-in-time dependency resolution and context injection.

## [0.0.2] - 2026-01-27

### Fixed
- **Configuration State Duplication**: Resolved a critical bug where bundled CLI state was duplicated, causing "Config not loaded" errors. Corrected by implementing a global singleton registry using `globalThis` and `Symbol.for`.

## [0.0.1] - 2026-01-24

### Added
- **Parallel Multi-Worker Support**: Introduced `WorkerPool` for dynamic scaling.
- **Workflow Engine**: Implemented TOML-based "Formulas".
- **Dynamic Task Decomposition**: Enabled Worker Agents to delegate subtasks.
- **NPM Package Readiness**: Configured package metadata and CLI entry points.

### Changed
- **Documentation**: Comprehensive update to `USER-GUIDE.md` and technical docs.
