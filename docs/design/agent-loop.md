# A real loop mechanism for agents

**Date:** 2026-12-12
**Status:** Design. No code in this document.
**Scope:** A sanctioned way to run a unit of agent work repeatedly until an
outcome (not until a clock), with a hard ceiling, cancellation, a ledger and a
budget. Covers the daemon's `loop` tool family, not the `while` in a harness
prompt.
**Code base:** `agentproto/ts` `main` @ `8fce9f2a3`.
**Specs:** AIP-15 WORKFLOW (loop step), AIP-41 ROUTINE (schedule-driven
repetition), AIP-58 RUN (record + event log).

Paths are relative to `packages/` unless stated otherwise.

---

## 1. Problem

Agents and orchestrators repeatedly need "do this again until it is done":
poll a build, retry a failing gate, re-prompt a reviewer, iterate a draft.
Today every caller hand-rolls the loop:

```
prompt -> session_monitor -> read output -> decide -> prompt -> ...
```

Each caller invents its own stop condition, its own iteration cap, its own
wait primitive and its own notion of "done". The consequences are the ones
this task was opened for:

- **unbounded loops** — nothing forces a maximum iteration or a spend cap;
- **duplicated logic** in host apps, with different notions of "the agent
  finished";
- **no audit trail** — a loop is not a run, so `run.events` /
  `workflow_status` cannot report what happened;
- **no cancellation** — a wedged loop can only be killed by killing the
  session;
- **no progress** — the loop's intermediate outputs are lost unless the
  caller persists them itself.

Time-based repetition is already covered by **cron** (`cron-scheduler.ts`) and
**AIP-41 routines** (`routine-registrar.ts`): they answer "every N minutes",
not "until this condition holds". **`turnRetry`** (`agent-start-schema.ts`)
retries one failed turn on an error class; it does not repeat a task. Neither
is a loop.

## 2. What already exists (cite before inventing)

| Piece | Where | What it already gives a loop |
|---|---|---|
| AIP-15 loop step | `workflow/src/types.ts:276` `StepLoop { kind:"loop", while, max_iterations, steps }` | The declarative loop body. |
| Runtime loop step | `workflow-runtime/src/types.ts:225` `LoopStep { while: Selector<boolean>, maxIterations, body }` | The executable form; the selector is evaluated over the current bindings. |
| Loop execution | `workflow-runtime/src/run-workflow.ts:1614` | A real `while (iterations < maxIterations && while(...))` with a hard ceiling. |
| Agent step | `workflow-runtime/src/types.ts:433` `AgentStep` (spawn `adapter`, or reuse `sessionRef`) | The loop body spawns a session per iteration, or re-prompts within one iteration. |
| Run ledger | `run/src/run-record.ts`, `run/src/run-event-log.ts` (AIP-58) | Every loop iteration is already `step.started` / `step.succeeded`; the run is resumable and cancellable. |
| Cancel / retry | `runtime/src/workflow-tool-registry.ts` (`workflow_cancel`, `workflow_retry`) | Cancel mid-run; retry from the first non-succeeded step. |
| Budget | `workflow-runtime/src/types.ts:1032`, `:856` (`maxTotalCostUsd`, `spentUsd`, `budget_exceeded`) | Per-run spend ceiling that the next spawn checks. |
| Wait primitives | `session_monitor`, `session_follow`, `inbox_wait` | For a hand-rolled loop only; a workflow loop does not need them. |
| Completion gate | `policy_attach` (`policy_attach` / `policy:passed`) | One turn's completion, not a loop. |

**Bottom line:** the loop primitive already exists, is tested, journaled,
budgeted and cancellable. What does **not** exist is a first-class way to
reach it for an ad-hoc single-agent loop, and a formal **stop contract** —
"how does the agent say it is done in a way the loop can evaluate?" The task
ledger already answers a related question with `task_update { status: "done" }`
(`runtime/src/task-ledger.ts`), but not the iteration-local one.

## 3. Options

### A. New MCP tool `session_loop { sessionId, prompt, until, maxIterations }`
Pro: obvious one-call API. Con: duplicates the run substrate (record, event
log, cancel, retry, budget) and the workflow loop step; two loop engines to
keep in sync.

### B. Reuse the workflow loop; add a thin `loop_run` sugar
Expose the existing `LoopStep` as the mechanism. Add one small tool that
compiles a `LoopSpec` into an in-memory `RuntimeWorkflow` whose body is one
`AgentStep` (reusing a session via `sessionRef`) plus a predicate step, then
calls the existing runner. No new engine.

### C. New AIP "LOOP" doctype
Pro: declarative, reusable. Con: AIP-15 already declares the loop step;
adding a second spec for the same shape is drift. Only worth it if loops need
to outlive a run (they do not — a loop **is** a run).

### D. Do nothing, document the recipe
Pro: zero code. Con: leaves the unbounded/duplicated loop problem in every
host app; the task explicitly asks for a mechanism.

## 4. Recommendation — B

Keep **one** loop engine: the AIP-15/AIP-58 run. Add a discovery/ergonomics
tool, `loop_run`, that is a compiler in front of it — not a second runner.

### 4.1 The stop contract

A loop stops on the **first** of these, evaluated between iterations:

1. **Explicit done.** The body's last step writes a `done` value to a named
   binding (a `tool` step, or an agent that calls `task_update` and the
   predicate reads the task status). This is the sanctioned signal; a prompt
   saying "done" is not.
2. **Predicate false.** `while` (here `until`) reads the binding and returns
   false.
3. **`maxIterations`.** Mandatory, no default; refused above a daemon cap.
4. **Budget.** `maxCostUsd` (run-level) is checked before each spawn and
   fails the run with `budget_exceeded`, never silently continues.
5. **Cancel.** `workflow_cancel` stops the in-flight iteration and marks the
   rest skipped; a cancelled run writes no success.

Because the loop is a workflow run, all five already have a home; only (1)
needs a documented convention.

### 4.2 `loop_run` shape (proposed)

```
loop_run {
  adapter: string           // the agent to run
  prompt: string            // sent each iteration
  until: string             // selector over the last iteration's output
  maxIterations: number     // required, clamped by a daemon max
  maxCostUsd?: number       // threaded to the run's budget
  continuity?: "fresh" | "same-session"  // default "same-session"
  cwd?, workspaceSlug?, profileRef?, model?, ...
}
```

It compiles to:

```
RuntimeWorkflow {
  steps: [{
    kind: "loop", id: "loop", while: NOT(until), maxIterations,
    body: [
      { kind: "agent", id: "work", adapter, prompt },
      { kind: "tool", id: "evaluate", ... }   // optional, or `until` reads work's output
    ]
  }]
}
```

**One runtime addition, not a second engine.** Today an `AgentStep` with
`adapter` spawns a **new** session every time the step executes
(`run-workflow.ts:780-806`); `sessionRef` only re-prompts a session produced
by a step **earlier in the same iteration** (`:814`). For `continuity:
"same-session"` the compiler must make the loop body reuse the session it
spawned on iteration 1, passing the iteration's output back as the next
prompt. That is a property of the loop, not of the agent step, and it can be
expressed in the compiler/runtime with a single "reuse the loop's session"
flag; it does not need a new runner. `continuity: "fresh"` keeps today's
per-iteration spawn and is the right choice for an independent retry.

and dispatches through the same runner `workflow_run_file` uses
(`workflow-tool-registry.ts`). It returns a `runId` immediately; poll with
`workflow_status`, cancel with `workflow_cancel`, resume with
`workflow_retry`.

### 4.3 Non-goals

- No new persistence format. The run record and its `events.jsonl` are the
  loop's state.
- No cross-run loop. A loop that must survive the daemon is a **routine**
  (AIP-41) that fires a workflow; do not make the loop itself a daemon job.
- No silent "resume where I left off" inside one iteration: an iteration is
  the retry unit (`StepRetry` / `workflow_retry`), not a checkpoint.

## 5. Steps

1. **Define `LoopSpec` + compile.** Add `compileLoop(spec): RuntimeWorkflow`
   next to the other compilers (`workflow-runtime/src/compile-workflow.ts`),
   reusing `LoopStep` and `AgentStep`. Pure; testable without a daemon.
2. **Tool + validation.** Register `loop_run` in
   `runtime/src/orchestration-tools.ts`; refuse a missing/zero
   `maxIterations`, clamp to a daemon maximum, and refuse `until` that is not
   a selector the evaluator accepts.
3. **Stop convention.** Document the `done` binding and add it to the tool
   doc (`tool-docs/workflows.ts` is the family doc). One sentence in the
   prompt template: return `done: true` (structured output) rather than the
   word "done".
4. **Progress + cancel.** Surface `runId` and point at `run_events` /
   `workflow_status`; `workflow_cancel` must kill the in-flight agent step
   (already true) and never leave the loop `running`.
5. **Budget.** Thread `maxCostUsd`; assert the `budget_exceeded` path stops
   the loop rather than retrying forever.
6. **Docs + example.** A WORKFLOW.md example with a real loop (e.g. iterate a
   patch until a targeted test passes, bounded at 5) and the `loop_run`
   one-liner.
7. **Deprecate nothing.** If `loop_run` proves sufficient, add a "prefer
   loop_run over a hand-rolled poll" note to the agent recipes; do not remove
   the workflow loop step.

## 6. Tests

Unit (no daemon):

- `compileLoop` produces one `LoopStep` with the given `maxIterations` and the
  body in order; a missing `maxIterations` throws.
- The predicate is evaluated over the last iteration's bindings, not over the
  workflow input (a regression that would make `until` always true).
- A predicate error fails the run; it never loops.

Integration (runner + fake adapter):

- Loop stops on `done` after N < max iterations; `run.events` has N
  `step.started` / `step.succeeded` pairs and ends `succeeded`.
- Loop stops at `maxIterations` when `done` never arrives; end state is
  `succeeded` (not an infinite loop) and the last output is kept.
- `workflow_cancel` mid-iteration ends the run `cancelled`, kills the agent
  session, and marks remaining body steps `skipped`.
- Budget: with `maxCostUsd` below the second spawn's cost, the second
  iteration fails with `budget_exceeded` and the run is `failed`, not
  `succeeded`.
- `workflow_retry` after a failed iteration re-runs only that iteration
  (earlier iterations replay from the journal).

Guard:

- `maxIterations` above the daemon cap is refused at tool time with a clear
  message; `0` and negative are refused.

## 7. Open questions

- Should `loop_run` accept more than one agent step in the body, or stay the
  single-session sugar and push multi-step loops to a WORKFLOW.md? (Lean:
  single-session sugar; the file is the escape hatch.)
- Is the daemon maximum per loop a constant or a config key? (Lean: config,
  hot, with a conservative default; it is a safety valve, not a product
  knob.)
- Should the `done` signal be `done: true` in the step output or a task
  transition? (Lean: the step output; it keeps the loop independent of the
  task ledger, and a caller that wants a task can map it in the predicate.)
