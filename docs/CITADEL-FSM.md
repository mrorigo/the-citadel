# Citadel Finite State Machine (FSM)

This document describes the lifecycle of a **Pearl** (task) within The Citadel, detailing the states, transitions, and the actors (Conductor, Router, Worker, Gatekeeper) responsible for moving pearls through the system.

## Pearl States

A Pearl can exist in one of six domain statuses (mapped onto `prl`'s `open`, `in_progress`, and `closed` statuses using mutually exclusive labels):

```mermaid
stateDiagram-v2
    [*] --> open: Created
    open --> in_progress: Worker Picked Up
    open --> done: Short-circuit / Skip (Recovery)
    in_progress --> needs_human: ask_decision() / Protected Path
    needs_human --> open: Human Resolves Decision
    in_progress --> verify: submit_work()
    in_progress --> review: PR Opened
    in_progress --> open: Agent Crash / Zombie Recovery
    verify --> review: Gatekeeper Passes (Awaiting PR Merge)
    verify --> done: approve_work() / fail_work()
    verify --> open: reject_work()
    review --> done: PR Merged / Auto-Merged / Approved
    review --> open: Follow-up Feedback / Send Back
    done --> open: Manual Reopen / Follow-up
    done --> [*]
```

| Status            | Description                                                                                                                                           |
| :---------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`open`**        | The task is defined and ready for execution (provided dependencies are met). <br/> *Note: Pearls with `molecule:cooking` are hidden from the Router.* |
| **`in_progress`** | A **Worker Agent** (AI SDK, ACP, or Docker Sandbox) has claimed the task and is executing it.                                                         |
| **`needs_human`** | Execution is paused waiting for a structured human decision (`ask_decision`) or protected-path escalation (`requireHumanApprovalOn`).                 |
| **`verify`**      | The Worker has submitted work and is waiting for automated **Gatekeeper** (Evaluator) review.                                                         |
| **`review`**      | Automated checks passed; waiting for human PR review or `GitHubWatcher` merge / auto-merge.                                                           |
| **`done`**        | The task has been completed, verified, and (when applicable) merged.                                                                                  |

## State Validation & Persistence Guard

Transitions between states are guarded by strict rules and a persistence layer that ensures data integrity:

1.  **Strict Transitions**: Pearls can only move between states defined in the FSM (e.g., `verify -> open` is allowed).
2.  **Short-Circuiting**: `open -> done` is allowed for conditional tasks (e.g. recovery) that the Router determined are no longer necessary.
2.  **Completion Requirement**: To transition to `done`, a pearl **strictly requires** an `acceptance_test` property. This is enforced at the tool layer (e.g., `approve_work` schema).
    *   *Exception*: If the pearl has the `failed` label (Terminal Failure), this requirement is bypassed.
3.  **Persistence Guard (v0.1.23)**: The `WorkQueue` enforces idempotency for task completion. Once an agent tool (like `submit_work`) marks a ticket as `completed`, any subsequent automated Hook cleanup attempts are ignored. This prevents final "narration strings" from overwriting structured tool output.

---

## Lifecycle: The Worker

The **Worker** is responsible for transforming an `open` pearl into a `verify` pearl.

```mermaid
sequenceDiagram
    participant C as Conductor
    participant Q as WorkQueue
    participant W as Worker Hook
    participant A as Worker Agent
    participant B as Pearls DB

    Note over C: Cycle: Router
    C->>B: ready() (status=open & blockers=done)
    B-->>C: [Pearl A]
    C->>Q: Enqueue Ticket (Pearl A)

    Note over C: Cycle: Scale Pools
    C->>Q: Claim Ticket
    Q-->>W: Ticket (Pearl A)
    
    rect rgb(20, 20, 40)
        Note right of W: Worker Hook Start
        W->>B: Update status -> 'in_progress'
        
        W->>A: run(Pearl A)
        
        alt Agent Success
            A->>A: Tools (filesystem, etc.)
            A->>B: Tool: submit_work() -> status='verify'
            A-->>W: Success
        else Agent Failure / Zombie
            A-->>W: Exits without submit_work
        end
        
        Note right of W: Post-Run Check (Zombie Prevention)
        W->>B: get(Pearl A)
        B-->>W: Current Status
        
        alt Status is 'in_progress' (Zombie)
            W->>B: Update status -> 'open' <br/> labels=['agent-incomplete']
        end
    end
```

### Critical Transitions

1.  **Pickup**: When the Conductor's Worker Hook claims a ticket, it immediately sets `status = 'in_progress'`.
2.  **Success**: The `WorkerAgent` MUST call the `submit_work` tool. This tool updates `status = 'verify'`.
3.  **Zombie Prevention**: If the `WorkerAgent` exits (crashes, timeouts, or LLM refuses to tool-call) *without* transitioning the pearl, the Worker Hook detects this state mismatch. It explicitly rolls the pearl back to `status = 'open'` (adding an `agent-incomplete` label) so it can be retried.

---

## Lifecycle: The Gatekeeper

The **Gatekeeper** is responsible for verifying work, effectively functioning as a QA agent.

```mermaid
sequenceDiagram
    participant C as Conductor
    participant Q as WorkQueue
    participant G as Gatekeeper Hook
    participant E as Evaluator Agent
    participant B as Pearls DB

    Note over C: Cycle: Router
    C->>B: list('verify')
    B-->>C: [Pearl A]
    C->>Q: Enqueue Ticket (Pearl A)

    Note over C: Cycle: Scale Pools
    C->>Q: Claim Ticket
    Q-->>G: Ticket (Pearl A)
    
    rect rgb(20, 40, 20)
        Note right of G: Gatekeeper Hook Start
        
        G->>E: run(Pearl A)
        
        alt Validation Pass
            E->>B: Tool: approve_work() -> status='done'
        else Validation Fail
            E->>B: Tool: reject_work() -> status='open'
        else Agent Failure
            E-->>G: Exits without decision
        end
        
        Note right of G: Post-Run Check
        G->>B: get(Pearl A)
        
        alt Status is 'verify' (Zombie)
            G->>B: Update status -> 'verify' <br/> labels=['evaluator-incomplete']
            Note right of G: Remain in 'verify' for re-evaluation
        end
    end
```

### Critical Transitions

1.  **Pickup**: The Gatekeeper picks up pearls in `verify` status.
2.  **Approval**: If the **EvaluatorAgent** calls `approve_work`, the pearl becomes `done`.
3.  **Rejection**: If the **EvaluatorAgent** calls `reject_work`, the pearl becomes `open` (with a `rejected` label). This allows the Router to immediately re-queue the work for a new Worker attempt.
4.  **Zombie Prevention**: If the agent exits without decision, the Hook detects that the status is still `verify`. It adds an `evaluator-incomplete` label but keeps the status as `verify` so it is immediately eligible for re-evaluation by another Gatekeeper.

---

## Failure Modes & Recovery

| Failure Scenario           | Detected By                                | Action Taken     | Resulting State                   |
| :------------------------- | :----------------------------------------- | :--------------- | :-------------------------------- |
| **Worker Crash**           | Conductor Worker Hook (try/catch)          | Mark as failed   | `open` + `failed`, `agent-error`  |
| **Worker No-Op**           | Conductor Worker Hook (post-run logic)     | Rollback to open | `open` + `agent-incomplete`       |
| **Gatekeeper Crash**       | Conductor Gatekeeper Hook (try/catch)      | Log error        | `verify` + `evaluator-error`      |
| **Gatekeeper No-Op**       | Conductor Gatekeeper Hook (post-run logic) | Flag for retry   | `verify` + `evaluator-incomplete` |
| **Stuck in `in_progress`** | Router (stuck pearl recovery)              | Reset to open    | `open` + `auto-recovered`         |
| **Gatekeeper Rejection**   | EvaluatorAgent (`reject_work`)             | Reset to open    | `open` + `rejected`               |

This robust state machine ensures that **no task is ever left behind** (Zombified), regardless of LLM stability or runtime errors.

### 5. Self-Correction Loop (v0.1.36+)
While the FSM defines outer transitions between agents, `CoreAgent` implements an **Inner Feedback Loop**. If an agent makes an invalid tool call (e.g., Gatekeeper forgets `acceptance_test`), the system catches the Zod error and returns it to the agent, prompting an immediate retry with the correct schema. This prevents unnecessary "reject" cycles or crashes.

---

## Technical Observations & Edge Cases

While the FSM provides strong resilience, the following edge cases and architectural choices should be noted:

### 1. Implicit Sub-States (Labels)
Citadel uses labels as semantic modifiers to the 4 primary states. This creates "sub-states" that the Conductor logic must check:
- **`open` + `failed`**: A task that encountered a critical error and is pending manual intervention or a specific retry strategy.
- **`open` + `agent-incomplete`**: A task that was attempted but where the agent exited prematurely.
- **`open` + `recovery`**: A conditional task that the Router will either skip (via `open -> done`) or allow to run (if it stays `open`).
- **`open` + `molecule:cooking`**: A temporary state during Molecule instantiation where the Router ignores the head.
- **`open` + `rejected`**: A task that was rejected by the Gatekeeper and is pending rework by a Worker.
- **`open` + `auto-recovered`**: A task that was stuck in `in_progress` with no active ticket and was automatically reset by the Router.

### 2. Deterministic Routing
The Conductor routes pearls based on their status without requiring LLM inference:
-   **`open` status** → `worker` queue (uses pearl's priority field)
-   **`verify` status** → `gatekeeper` queue (uses pearl's priority field)

This deterministic routing is **synchronous** and eliminates race conditions that previously existed with async LLM calls. The only remaining check is a final TOCTOU (Time-of-Check to Time-of-Use) verification before enqueuing to ensure no ticket was created between checks.

### 3. Verification Retry Loops
When a Gatekeeper fails (e.g., `evaluator-incomplete`), the pearl remains in `verify`.
- **The Behavior**: It becomes immediately eligible for re-routing.
- **The Risk**: If the verification failure is systematic (e.g., environmental issues or bad test definitions), this can lead to a **tight retry loop** where evaluate agents are repeatedly invoked against the same failing task.
- **Future Improvement**: Implementing an exponential backoff or max-retry counter for the `verify` state.

### 4. Molecule Atomicity
Instantiating complex Molecules is non-atomic at the database level (pearls are created before wiring is complete).
- **The Solution**: The `WorkflowEngine` tags all member pearls with `molecule:cooking`.
- **The Enforcement**: The Router ignores any pearl with the `cooking` label.
- **The Release**: Only after all wiring and piping is finalized does the engine remove the `cooking` label, making the entire molecule "visible" to the Conductor at once.

### 5. Recovery Pearl Shortcut
Recovery pearls follow a "Short-Circuit" path:
- If `blocker.status === 'done'` and no `failed` label is present, the Router automatically transitions the recovery pearl to `done` without ever enqueuing it.
- **Data Integrity**: This transition requires the Router to provide a mock `acceptance_test` (e.g. "Skipped: Dependency Succeeded") to satisfy the FSM's `done` state requirements.
- This effectively bypasses the sequence diagrams for common success paths.

### 5. Timeout & Stall Detection
The `WorkQueue` tracks ticket heartbeats.
- If a Worker or Gatekeeper process crashes without the Hook finishing (e.g. SIGKILL of the Conductor), the ticket remains `claimed`.
- The `release_stalled` mechanism monitors heartbeats and eventually returns these tickets to `pending`.
- The FSM handles "Agent Level" failures via the `try/catch` in the hooks, while the Queue handles "Process Level" failures via heartbeats.
