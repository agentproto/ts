# Workflows

A **workflow** is an ordered list of **stages**. Each stage is a group of
**steps** that spawn (or reuse) an agent session and run **concurrently**. An
explicit **barrier** gates the next stage: stage N+1 does not start until every
step of stage N has finished (or failed).

It is the `parallel()` half of a harness-style orchestration primitive. The
daemon exposes it as the `workflow_start` / `workflow_status` MCP tools, and
the [`agentproto workflow`](../verbs/workflow.md) verb drives the same runner
from the shell against a running [`serve`](../verbs/serve.md) daemon:
`workflow start` (stages JSON), `workflow run-file` (a `WORKFLOW.md` file),
`workflow status` / `workflow list` (inspect runs), `workflow cancel`, and
`workflow resolve` (answer a parked approval).

```
  stage 1                    barrier            stage 2
 ┌──────────────┐              │             ┌──────────────┐
 │ step ┃  step │  all done ───┼─── start ──▶│ step ┃  step │
 │ (run parallel)              │             │  may reuse a stage-1
 └──────────────┘              │             │  session via sessionRef
                               │             └──────────────┘
```

## Starting a workflow

`workflow_start` returns a `runId` immediately and runs in the background; poll
with `workflow_status`.

```jsonc
// workflow_start
{
  "workflowId": "review-then-fix",
  "stages": [
    {
      "label": "review",
      "steps": [
        { "label": "review-auth",  "adapter": "claude-code", "prompt": "Review auth.ts for bugs." },
        { "label": "review-db",    "adapter": "claude-code", "prompt": "Review db.ts for bugs." }
      ]
    },
    {
      "label": "fix",
      "steps": [
        // reuse the reviewer's session so the fixer sees its findings:
        { "label": "fix-auth", "sessionRef": "review-auth", "prompt": "Now fix what you found." }
      ]
    }
  ]
}
```

- **`adapter`** spawns a new session for the step; **`sessionRef`** reuses the
  session a prior step (any earlier stage) spawned, by that step's `label` —
  how a later stage acts on an earlier stage's output.
- **`policy`** decides what happens if a step's session asks for input
  mid-stage: `auto-allow` (send a canned prompt), `escalate` (webhook + timeout),
  or `fail`.
- **`notifyUrl`** fires a webhook on completion or escalation.

`workflow_status` reports each stage's steps with their `status` and `sessionId`,
so later work can inspect what a stage produced (e.g. `agent_output` on that
`sessionId`).

## Run a WORKFLOW.md file

The daemon also exposes `workflow_run_file`, which loads an AIP-15
`WORKFLOW.md` (plus optional `entry.mjs`) via the workflow loader and
runs it through the same engine as `workflow_start`. Poll the returned
`runId` with `workflow_status`.

| Parameter | Meaning |
| --------- | ------- |
| `path` | Absolute or workspace-relative path to the `WORKFLOW.md` file. |
| `input` | Optional invocation input, bound to `$input` in the compiled workflow. |
| `cwd` / `workspaceSlug` | Passed to spawned sessions. |
| `cacheKey` | Enables journal caching for the run. |
| `concurrencyGroup` | Cap how many runs of this group execute at once (with `concurrencyLimit`). |
| `concurrencyLimit` | Most runs of `concurrencyGroup` executing at once. Default `1`. Ignored without `concurrencyGroup`. |

A run over a group's cap is created at once with status `queued` (its `runId`
is returned) and starts, oldest first, as a running run of the group ends.
`workflow_cancel` drops a queued run; a daemon restart fails it. Every
`maintain` run shares the `maintain` group at `maintain.concurrency` (default
`2`), so `maintain_run { all: true }` no longer starts every repo at once.

A `WORKFLOW.md` can set **`resumeOnRestart: true`** (a top-level field) so a run
that a daemon restart interrupted is retried at the next boot: completed steps
replay from the journal and the interrupted step onward runs again. Only use it
for workflows whose steps are safe to run twice (dry-run plans, apply steps that
re-check every entry before touching it). The built-in `maintain` workflow opts
in.

## Which primitive?

| Use | Shape |
| --- | --- |
| **`workflow_start`** | Stages of **parallel** steps with a **barrier** between stages. A flat sequential list is just single-step stages. |
| [**`run-swarm`**](../verbs/run-swarm.md) | A **kernel-driven loop** — a dispatcher picks who speaks each turn over a shared conversation substrate. |

Reach for a workflow when the work is a fixed DAG of stages (a straight
sequence with joins is single-step stages); a swarm when turn-taking is
dynamic and conversation-driven.

## Resume cache

A workflow run can **journal** its steps so a re-run replays unchanged work
instead of re-spawning sessions. Pass a **`cacheKey`** on the run and mark the
idempotent steps **`cacheable: true`**:

```jsonc
{
  "workflowId": "nightly-audit",
  "cacheKey": "nightly-audit",           // enables the journal for this run
  "stages": [
    { "steps": [
      { "label": "scan", "adapter": "claude-code",
        "prompt": "Summarize the changelog since the last tag.",
        "cacheable": true }                // idempotent → safe to replay
    ] }
  ]
}
```

On the next `workflow_start` with the **same `cacheKey`**, any `cacheable` step
whose resolved inputs (prompt + adapter + `sessionRef`) are unchanged replays its
journaled output — no session spawn, no cost. The journal is file-backed under
`~/.agentproto/workflow-cache/`. Only mark steps `cacheable` when re-running them
would be wasteful rather than wrong; most agent steps have side effects and
should stay uncached.

## Optional tool steps

A `tool` step in a WORKFLOW.md can name a tool another app provides. Mark it
`optional: true` when the workflow should still work without that app:

```yaml
steps:
  - id: lookup
    kind: tool
    tool: other_app_read
    optional: true
    inputs: { q: "$input.q" }
  - id: gate
    kind: branch
    branches:
      - { when: "$steps.lookup.unavailable == true", next: fallback }
    default: use
    join: done
  - id: use
    kind: tool
    tool: local_report
    inputs: { hit: "$steps.lookup" }
  - id: fallback
    kind: tool
    tool: local_report
    inputs: { hit: "nothing found" }
  - id: done
    kind: tool
    tool: local_report
    inputs: { hit: "finished" }
```

`other_app_read` and `local_report` are made-up tool names: use your own.

- **At install**, a tool that is not registered and is cited only by optional
  steps no longer refuses `app_install`: the result carries a warning naming the
  tool and the workflow (so a typo shows). A tool cited by at least one required
  step still refuses, even if an optional step cites it too.
- **When the step starts**, the daemon checks whether the tool is registered
  then, not at install. An app that arrives or leaves in between is seen. An
  absent tool makes the step succeed with `{ "unavailable": true, "tool": "<id>" }`
  and the workflow goes on. That result is never cached (`cacheable`), so the next
  run looks again.
- **Only absence is tolerated.** A tool error, a refused session, a refused
  approval, a timeout, or a daemon that is not ready yet fails the step, optional
  or not. A required step whose tool is gone fails as before.
- **Reading the result:** `$steps.lookup.unavailable` is `true` when the tool was
  absent. When the tool ran, the reference is missing, not an error: it reads as
  absent in a step input and is not equal to `true` in a `branch` condition. Test
  `== true`.
- `optional` must be a boolean and is only valid on a `tool` step; anything else
  is refused when the workflow is defined or compiled.

## Retry a failed run (AIP-58 §6)

`workflow_retry({ runId })` starts a NEW run (its own runId + AIP-58 §4
workspace, `retryOf` pointing at the original) that replays every step the
original already completed — no re-spawn — and re-executes only from the
first step that never succeeded. Unlike the `cacheKey` resume cache above,
this needs no setup: every run journals its own steps internally, so
`workflow_retry` works even when the original never passed a `cacheKey` or
marked any step `cacheable`. Refused on a still-running or already-succeeded
run — only a `failed`/`cancelled` run is retryable. An optional `input`
override re-resolves every step against the new value; a step whose resolved
input changes as a result (directly, or transitively via an upstream step it
depends on) re-executes instead of replaying — the same resolved-input-hash
comparison the resume cache above uses, not a separate mechanism.

```jsonc
{ "runId": "wfrun_..." }
// → { "runId": "wfrun_...", "status": "running", "retryOf": "wfrun_..." }
```

## The engine underneath

`workflow_start` translates onto
[`@agentproto/workflow-runtime`](https://github.com/agentproto/ts/blob/main/packages/workflow-runtime/README.md)
— a typed step algebra (`tool`, `agent`, `pipeline`, `map`, `branch`, `loop`,
`parallel`, `approval`, `suspend`, `subworkflow`, …) walked by a single
interpreter. The MCP surface exposes the agent-session **stage/barrier** subset
plus **resume-cache**. When you **embed** the engine directly you also get:

- **`pipeline`** — N items through K stages with **no cross-item barrier** (each
  item flows independently; wall-clock = slowest single chain).
- **structured output** — validate an agent step's final message against a schema
  and **re-prompt on mismatch**.
- **aggregate budget** — `maxTotalCostUsd` caps summed session cost across the
  run; the next spawn past the cap fails `budget_exceeded`.

See the package README for the embedding API and examples.

For when to use this default engine versus the Mastra or AI SDK projections, see
[Workflow engines and projections](workflow-engines.md).
