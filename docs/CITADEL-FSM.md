# Citadel Finite State Machine (FSM)

This document describes the lifecycle of a **Pearl** (task) in The Citadel. It covers the six domain states, valid transitions, mechanical gates, bounded Architect Triage, and failure recovery.

---

## Pearl States

A Pearl exists in one of six domain statuses (mapped onto `prl`'s `open`, `in_progress`, and `closed` statuses using mutually exclusive labels):

```mermaid
stateDiagram-v2
    [*] --> open: Created
    open --> in_progress: Worker or Triage Claimed
    open --> done: Short-Circuit / Skip (Recovery)
    in_progress --> needs_human: ask_decision() / Protected Path / fail_work() (triage exhausted)
    in_progress --> open: fail_work() -> Triage / resolve_triage(reopen) / Crash Recovery
    needs_human --> open: Human Resolves Decision
    needs_human --> done: Human Approves or Closes Failed
    in_progress --> verify: submit_work() (Mechanical Proofs Pass)
    in_progress --> review: submit_work() with pr_url
    verify --> review: Gatekeeper Passes (Awaiting PR Merge)
    verify --> done: approve_work() (Lands Slot / Auto-Land)
    verify --> open: reject_work() / Unclosed Blocker Bounce
    verify --> needs_human: reject_work() >= maxRejections (triage exhausted)
    review --> done: PR Merged / Auto-Merged / Approved
    review --> open: Follow-up Feedback / Send Back
    done --> open: Manual Reopen / Follow-up
    done --> [*]
```

| Status | Description |
| :--- | :--- |
| **`open`** | Task is defined and ready once all blocking dependencies are `done`. Pearls tagged `molecule:cooking` are hidden from the Router. |
| **`in_progress`** | A **Worker** (AI SDK, ACP, Docker Sandbox, or Remote Runner) or a read-only **Architect Triage** agent has claimed the task. |
| **`needs_human`** | Execution is paused for a structured human decision (`ask_decision`), a protected-path fence (`requireHumanApprovalOn`), a budget fence, or post-triage escalation. |
| **`verify`** | The worker passed mechanical proofs and submitted work for automated **Gatekeeper** (Evaluator) review. |
| **`review`** | Automated checks passed; waiting for human PR review or `GitHubWatcher` merge / auto-merge. |
| **`done`** | Task is verified, integrated (when applicable), and closed. |

---

## State Validation & Mechanical Gates

Citadel enforces five mechanical invariants across state transitions:

1. **Strict Transitions:** Pearls move only along transitions defined by the FSM (for example, `in_progress -> done` is rejected; work must pass through `verify`).
2. **Mechanical Proof Gate (`submit_work`):** Before moving `in_progress -> verify`, Citadel checks that declared non-glob `affected_files` exist and runs required `command` proofs. Passing results on a clean Git worktree are cached in `.citadel/proof-cache.sqlite` keyed by `(HEAD^{tree}, command)` for 60 minutes. Failing proofs block submission in-place so the worker fixes them before waking the Gatekeeper.
3. **Completion Requirement:** Moving to `done` requires an `acceptance_test` value (enforced by `approve_work` and `prl`). Terminal human closures with the `failed` label bypass this requirement.
4. **Dependency Invariant & Deadlock Guard:** `prl` refuses to close any pearl that still has an unclosed `blocks` dependency. Before dispatching a Gatekeeper, `Conductor.routeVerifyPearls()` checks `pearl.blockers`; if any blocker is not `done`, it automatically bounces the pearl `verify -> open` to prevent mutual worktree/dependency deadlocks.
5. **Persistence Guard:** `WorkQueue` enforces idempotency for ticket completion. Once an MCP tool (`submit_work`, `resolve_triage`, `approve_work`) completes a transition, trailing narration strings or hook cleanup cannot overwrite structured output.

---

## Lifecycle: The Worker

The **Worker** transforms an `open` pearl into a `verify` (or `review`) pearl.

```mermaid
sequenceDiagram
    participant C as Conductor
    participant Q as WorkQueue
    participant W as Worker Hook
    participant A as Worker Agent
    participant P as ProofCache
    participant B as Pearls DB

    Note over C: Cycle: Router
    C->>B: ready() (status=open & blockers=done)
    B-->>C: [Pearl A]
    C->>Q: Enqueue Ticket (Pearl A)

    Note over C: Cycle: Scale Pools
    C->>Q: Claim Ticket
    Q-->>W: Ticket (Pearl A)

    rect rgb(20, 20, 40)
        Note right of W: Worker Execution
        W->>B: Update status -> 'in_progress'
        W->>A: run(Pearl A)

        alt Work Complete
            A->>P: submit_work() -> run/cache command proofs
            alt Proofs Pass
                P->>B: Update status -> 'verify' (or 'review')
            else Proofs Fail
                P-->>A: Reject submission with error output
            end
        else Worker Blocker
            A->>B: fail_work() -> Triage ('open' + triage:active) or 'needs_human'
        else Agent Exit Without Tool Call
            A-->>W: Exits still 'in_progress'
        end

        Note right of W: Post-Run Zombie Check
        W->>B: get(Pearl A)
        alt Status is still 'in_progress'
            W->>B: Update status -> 'open' (labels=['agent-incomplete'])
        end
    end
```

### Critical Worker Transitions

1. **Pickup:** The Worker Hook claims the queued ticket and transitions the pearl to `in_progress`. For Goal runs with `worktree.parallelSlots > 1`, disjoint leaf tickets execute concurrently in warm worktree slots.
2. **Submission:** Calling `submit_work` runs required command proofs (using `.citadel/proof-cache.sqlite`), records a single summary line in the Audit log, and transitions the pearl to `verify` (or `review` if `pr_url` is set).
3. **Blocker (`fail_work`):** Calling `fail_work` never closes a pearl. If triage attempts remain (`triage_count < maxTriageAttempts`), Citadel routes the pearl to **Bounded Architect Triage** (`open` + `triage:active`). Otherwise, Citadel escalates to `needs_human` with a `worker_failed` Decision Card and aborts the active ACP turn.
4. **Zombie Prevention:** If the worker exits without calling a transition tool (after bounded ACP continuations), Citadel clears the saved session and returns the pearl to `open` with `agent-incomplete`.

---

## Lifecycle: Bounded Architect Triage

When a worker ticket hits `fail_work` or reaches `autonomy.maxRejections` (default `4`), Citadel checks the resolved triage policy (`step.triage` -> formula `[triage]` -> `autonomy.triageRole` / `autonomy.maxTriageAttempts`, default `architect` / `1`).

1. **Eligibility & Hard Cap:** Planning, audit (`step:verify_phase`), gate, architect, and integrator tickets are never triaged. Once `triage_count >= maxTriageAttempts`, further blockers or max rejections escalate directly to `needs_human` (human retries do not reset `triage_count`).
2. **Read-Only Triage Turn:** `Conductor` routes `triage_pending === true` pearls to the configured triage role in read-only mode. `submit_work` is blocked during and immediately after triage.
3. **Resolution (`resolve_triage`):**
   - `reopen_with_guidance`: Clears `triage_pending`, removes `triage:active`, adds `triage:guided`, appends diagnosis and guidance to `context.triage_history` (injected into the worker's next prompt), optionally appends `addAffectedFiles`, caps remaining Gatekeeper attempts to at most 2 (`max(0, maxRejections - 2)`), aborts the triage ACP turn cleanly, and reopens the pearl to `open`.
   - `escalate_human`: Clears `triage_pending`, removes `triage:active`, adds `triage:escalated`, and transitions to `needs_human` with a plain-language Decision Card and **Architect diagnosis**.
4. **Crash Fail-Safe:** If the triage agent crashes, times out, or exits without calling `resolve_triage`, Citadel immediately clears `triage_pending` and escalates to `needs_human` (`architect_triage_fallback`).

---

## Lifecycle: The Gatekeeper

The **Gatekeeper** (Evaluator) verifies submitted work in `verify` status.

```mermaid
sequenceDiagram
    participant C as Conductor
    participant Q as WorkQueue
    participant G as Gatekeeper Hook
    participant E as Evaluator Agent
    participant B as Pearls DB

    Note over C: Cycle: routeVerifyPearls()
    C->>B: list('verify')
    B-->>C: [Pearl A]
    alt Unclosed Blocker Exists
        C->>B: Bounce status -> 'open' (prevent deadlock)
    else Blockers Done
        C->>Q: Enqueue Ticket (Pearl A, targetVerifier)
    end

    Note over C: Cycle: Scale Pools
    C->>Q: Claim Ticket
    Q-->>G: Ticket (Pearl A)

    rect rgb(20, 40, 20)
        Note right of G: Gatekeeper Execution
        G->>E: run(Pearl A + Mechanically Verified Proofs)

        alt Validation Pass
            E->>B: approve_work() -> land slot/autoLand -> status='done'
        else Validation Fail (< maxRejections)
            E->>B: reject_work() -> status='open'
        else Validation Fail (>= maxRejections)
            E->>B: reject_work() -> Triage ('open') or 'needs_human'
        else Agent Exit Without Decision
            E-->>G: Exits still 'verify'
        end

        Note right of G: Post-Run Check
        G->>B: get(Pearl A)
        alt Status is still 'verify'
            G->>B: Keep 'verify' (labels=['evaluator-incomplete'])
        end
    end
```

### Critical Gatekeeper Transitions

1. **Approval (`approve_work`):**
   - For parallel worktree slot tickets, Citadel lands the slot onto the Goal branch via serialized rebase and fast-forward before marking the pearl `done`.
   - For standalone Quick Tasks with `autoLand: true`, Citadel fast-forwards the worktree branch onto `main` automatically.
   - For `step:verify_phase` audits returning `verdict: "remediate"`, Citadel tags the parent Phase Gate `phase:awaiting-remediation` **before** marking the audit pearl `done`, holding the gate open for remediation slices or human dismissal.
2. **Rejection (`reject_work`):** Clears the worker's ACP session, increments `rejection_count`, and appends feedback to `rejection_history`. Below `maxRejections`, it returns the pearl to `open`. At `maxRejections`, it triggers Bounded Architect Triage (if attempts remain) or escalates to `needs_human`.
3. **Zombie Prevention:** If the Gatekeeper exits without calling `approve_work` or `reject_work`, the pearl stays in `verify` with `evaluator-incomplete` for re-evaluation.

---

## Failure Modes & Recovery

| Failure Scenario | Detected By | Action Taken | Resulting State |
| :--- | :--- | :--- | :--- |
| **Worker Crash** | Conductor Worker Hook (`catch`) | Clear active controller, mark error | `open` + `failed`, `agent-error` |
| **Worker No-Op** | Conductor Worker Hook (post-run) | Clear session, rollback to open | `open` + `agent-incomplete` |
| **Worker Blocker (`fail_work`)** | MCP `fail_work` | Route to triage (if budget remains) or escalate | `open` + `triage:active`, or `needs_human` |
| **Triage Crash / No-Op** | Conductor Worker Hook (`fallbackEscalateFromTriage`) | Clear `triage_pending`, create Decision Card | `needs_human` + `triage:escalated` |
| **Gatekeeper Crash** | Conductor Gatekeeper Hook (`catch`) | Log error, keep in verify | `verify` + `evaluator-error` |
| **Gatekeeper No-Op** | Conductor Gatekeeper Hook (post-run) | Flag for re-evaluation | `verify` + `evaluator-incomplete` |
| **Gatekeeper Rejection** | MCP `reject_work` | Return to open, triage at `maxRejections`, or escalate | `open`, `open` + `triage:active`, or `needs_human` |
| **Verify With Open Blocker** | Conductor `routeVerifyPearls()` | Clear session, bounce before dispatch | `open` |
| **Stale Heartbeat (`in_progress`)** | `StuckWorkSweeper` | Reset to `open` up to `maxStaleRecoveries` (default `1`), then escalate | `open` + `auto-recovered`, or `needs_human` |

---

## Technical Observations & Sub-States

### 1. Implicit Sub-States (Labels)
Citadel uses labels as semantic modifiers on the six primary states:

- **`open` + `molecule:cooking`**: Temporary state during Molecule instantiation; hidden from the Router until all dependencies are wired.
- **`open` + `triage:active`**: Queued for read-only Architect Triage (`context.triage_pending === true`).
- **`open` + `triage:guided`**: Reopened by Architect Triage with diagnosis and guidance saved in `context.triage_history`.
- **`open` + `recovery`**: Conditional `on_failure` step; skipped (`open -> done`) if its upstream step succeeds without failure.
- **`open` + `agent-incomplete` / `auto-recovered` / `failed`**: Retriable worker failure or stale-heartbeat recovery states.
- **`needs_human` + `hitl:decision` / `escalation` / `triage:escalated`**: Paused with a structured `context.pending_decision` awaiting human input.
- **`phase:awaiting-remediation`** (on Phase Gate epics): Prevents auto-closing a Phase Gate while remediation tickets from a `step:verify_phase` audit are pending.

### 2. Deterministic Routing
The Conductor routes pearls deterministically without LLM inference:

- `open` (with `triage_pending === true`) -> configured triage role pool (default `architect`).
- `open` (normal) -> `pearl.assignee` / `context.role` pool (default `worker`), respecting worktree locks and parallel slot eligibility.
- `verify` (with all blockers `done`) -> `context.verifier` pool (default `gatekeeper`).

### 3. Molecule Atomicity
Complex Molecules are created non-atomically across multiple `prl` writes. `WorkflowEngine` tags every newly created pearl with `molecule:cooking` until all `needs`, `on_failure`, and data-piping links are wired, then removes `molecule:cooking` so the graph becomes visible to the Router at once.

### 4. Recovery Pearl Shortcut
If an `on_failure` recovery pearl's upstream blocker reaches `done` without the `failed` label, the Router short-circuits the recovery pearl directly (`open -> done`) with `acceptance_test: "Skipped: All dependencies succeeded without failure."`.

### 5. Heartbeat & Stall Detection
`WorkQueue` tracks ticket heartbeats. `StuckWorkSweeper` detects tickets whose heartbeat exceeds `autonomy.staleHeartbeatSeconds` (default `120`s) and recovers them to `open` up to `autonomy.maxStaleRecoveries` (default `1`) before escalating to `needs_human`.
