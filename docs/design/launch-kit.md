# A repeatable launch kit for products (built from existing AIPs)

**Date:** 2026-12-12
**Status:** Design. No code in this document.
**Scope:** A reusable, declared process to take a product from "ready" to
"launched and measured": preparation checklist, assets (demo, posts,
landing), channels (Reddit, Hacker News, X, LinkedIn, Product Hunt), a
calendar, and measurement (traffic, installs, sign-ups).
**Code base:** `agentproto/ts` `main` @ `8fce9f2a3`.
**Specs:** AIP-15 WORKFLOW, AIP-20 WORK (work items), AIP-41 ROUTINE,
AIP-53 APP, AIP-58 RUN.

Paths are relative to `packages/` unless stated otherwise.

---

## 1. Problem

Every product launch repeats the same shape: a preparation checklist, a set
of assets, a sequence of channel posts, a calendar, and a measurement pass.
Today it lives in human memory plus ad-hoc documents. That gives:

- **drift** — the second launch reuses the first launch's half-updated
  checklist, with no record of what was skipped;
- **no gate** — an outbound post can go out before a human has approved the
  copy or the account is connected;
- **no calendar** — the launch dates and dependencies are not a machine
  object, so "what is due" is a person's job;
- **no measurement** — traffic/installs/sign-ups are collected by hand, if at
  all;
- **per-product duplication** — each product rebuilds the same flow.

The task is explicit: do **not** invent a format. Start from the AIPs we
have. This note maps the launch kit onto them and proposes the smallest
shippable unit.

## 2. What already exists (cite before inventing)

| AIP | Piece | Where | Role in a launch |
|---|---|---|---|
| AIP-15 | `WORKFLOW.md`: stages, parallel steps, `agent` steps, `approval` gates, `suspend` | `workflow/src/types.ts`; `workflow-runtime/src/run-workflow.ts` | The launch pipeline: prep → assets → channels → measure, with human gates and external waits. |
| AIP-41 | `ROUTINE.md`: `schedule` → `target` (`action`/`agent`/`workflow`/`tool`) | `routine/src/types.ts`, `runtime/src/routine-registrar.ts` | The calendar: daily metric pull, weekly status, day-of reminders. |
| AIP-20 | `WORK.md` + collections (work items) | `work/src/types.ts` | The checklist, as tracked items with an owner and a status. |
| AIP-58 | Run record + `run.events` | `run/src/run-record.ts`, `run/src/run-event-log.ts` | One launch = one run; the audit trail and resume/cancel. |
| AIP-53 | `defineApp`: agents + workflows + routines + data + UI, `app_run`, `app_state_*` | `app/src/types.ts`, `runtime/src/app-tools.ts`, `runtime/src/tool-docs/app.ts` | The shippable unit that bundles the above, with a stage/approval ledger. |
| App example | A bundled app as a directory: `.agentproto/APP.md`, agents/, workflows/, routines/ | `packages/apps/repo-maintenance/` | The template to copy. |
| Task ledger | `task_create` / `task_claim` / `task_update` on a board | `runtime/src/task-ledger.ts`, `task-tools.ts` | The live checklist when a launch is tracked as tasks rather than WORK collections. |
| Artifacts | `session_artifact_add` / `app_data_*` | `runtime/src/session-artifacts.ts`, `app-data-*.ts` | Durable assets (copy, images, landing HTML) with versions. |
| Approval | `approval_request` / `approval_wait`, and the `approval` workflow step | `runtime/src/approvals/` | A hard human gate before anything leaves. |

**Bottom line:** every stage of a launch already has a home. What is missing
is a **reusable app that declares the launch as data** instead of a new
doctype.

## 3. Options

### A. New AIP "LAUNCH" doctype
Pro: browsable, declarative. Con: duplicates AIP-15 (pipeline), AIP-41
(calendar), AIP-20 (checklist). A launch is a *composition*, not a new
primitive.

### B. A reusable **launch-kit app** (AIP-53)
A directory like `packages/apps/launch-kit/` containing:

```
.agentproto/APP.md                 # id, agents, workflows, routines, data
.agentproto/agents/launch-lead/AGENT.md
.agentproto/agents/copywriter/AGENT.md
.agentproto/agents/channel-runner/AGENT.md
.agentproto/agents/analyst/AGENT.md
.agentproto/workflows/launch/WORKFLOW.md
routines/launch-daily-metrics/ROUTINE.md
routines/launch-weekly-status/ROUTINE.md
```

Installed with `app_install`, run with `app_run`; each launch is one
`app_run` + one run/workflow. The app's `app_state_*` ledger
(`stage-started`, `gate-report`, `approval`, `stage-done`) is the calendar
and the audit trail.

### C. A `create-agentproto-app` template only
Pro: dead simple. Con: no runtime, no state ledger, no reuse of `app_run`;
just files a human runs by hand.

### D. A single `WORKFLOW.md` snippet in the docs
Pro: cheapest. Con: no packaging, no routines, no data; the same file is
copy-pasted per product.

## 4. Recommendation — B, with C as the entry point

Ship the **launch-kit app**, and let `create-agentproto-app` scaffold a copy
for a team that does not want to install a package. The app is the only unit
that already bundles agents, workflows, routines and durable data, and it
already has a stage/approval ledger.

### 4.1 The launch workflow (AIP-15)

One `WORKFLOW.md`, four stages, each a gate for the next:

1. **prep** — the checklist. A `map` over the WORK collection items, or a
   single agent step that opens/claims the items via `task_*`. Exit gate: no
   item left `blocked`.
2. **assets** — parallel `agent` steps for the demo script, the landing
   copy, and the channel posts; each writes a versioned artifact
   (`session_artifact_add`) under the app's `dataDir`.
3. **channels** — one step per channel, each preceded by an `approval` step
   (the copy and the target account are human-confirmed) and, where the
   channel needs OAuth or a manual publish, a `suspend` step. Nothing goes
   out without the gate.
4. **measure** — a `tool` step that reads the configured metric source and
   writes the numbers to app data; a final `agent` step summarises.

### 4.2 Calendar (AIP-41)

- `launch-daily-metrics`: `schedule.kind: "cron"` (e.g. `0 8 * * *`),
  `target.kind: "workflow"` → the measure step only.
- `launch-weekly-status`: weekly, `target.kind: "agent"` → the launch lead
  reports status from the run + work items.
- Day-of reminders: a one-shot cron fired by the workflow at launch time —
  or a `cron_create` job the launch step schedules, since routines are
  declarative and a launch date is per-instance.

### 4.3 Measurement

Do not invent a metric schema. Use `@agentproto/metric-source` (already in
the repo) as the adapter boundary; the kit ships a config that names the
source and the metric names (traffic, installs, sign-ups). With no source
configured the measure step writes `unavailable`, never a fabricated zero.

### 4.4 Safety

The kit is prepare-then-hand-back by construction: every outbound channel is
behind an `approval` (or `suspend`), so an unattended `app_run` cannot post.
The approval payload pins the exact copy and the account, so a later edit
invalidates it (`approval_consume`'s hash check).

## 5. Steps

1. **Scaffold the app** under `packages/apps/launch-kit/` mirroring
   `packages/apps/repo-maintenance/` (APP.md + agents + workflow + routines).
2. **Author the workflow** with the four stages above; make the channel list
   an `input` (so one kit serves every product) and the gates explicit.
3. **Author the agents**: launch lead (orchestrates, reports), copywriter
   (assets), channel runner (per-channel formatting + publish via a
   tool/connector), analyst (metrics + summary). Keep each AGENT.md small;
   the workflow carries the process.
4. **Wire the checklist**: either a WORK collection shipped with the app or
   the task ledger on the app's board; pick one and document it. (Lean:
   task ledger, because `app_run` already stamps a board and it survives a
   session restart.)
5. **Metric source**: ship a config example and a `tool` step; leave the
   source unset by default.
6. **First application**: run the kit for this project's own launch and keep
   the run as the worked example (the task says to capitalise on a real
   case). Fix the kit from what the real run exposes.
7. **Docs**: a README with `app_install`, `app_run`, the inputs, and where
   the calendar/state lives. Link it from the apps index if one exists.

## 6. Tests

- **Contract**: the app installs (`app_install` validates `APP.md`, the
  workflow, the routines, and the data dir) and `app_run` spawns the
  declared agents. A missing agent/workflow ref fails install, not run.
- **Gate**: a channel step cannot run before its `approval` step; a rejected
  approval routes to the reject branch and no post is emitted.
- **Calendar**: the routine registers as a cron job and `routine_trigger`
  fires the measure target; a disabled routine schedules nothing.
- **Measurement**: with no metric source the step records `unavailable`;
  with a fake source it records the numbers and a summary references them.
- **Resume**: a cancelled mid-launch run resumes with `workflow_retry`
  without re-posting an already-approved channel (the approval is consumed
  once; the step's journal entry prevents a replay).
- **Public-repo hygiene**: no private product or person name in the app,
  workflow, agents, routines or docs (`pnpm check:private-names`).

## 7. Open questions

- Does the kit ship as a repo app under `packages/apps/` (installable by id)
  or as a `create-agentproto-app` template? (Lean: both — the app is the
  runtime, the template is the forkable copy.)
- Checklist: WORK collection vs task ledger. (Lean: task ledger for the
  live launch; a WORK collection if a team wants the items versioned in
  git.)
- Which channels are in v1? (Lean: the five named in the task; each is a
  workflow input so a product can drop one without editing the app.)
- Where do assets live: app `dataDir` (durable, per install) or session
  artifacts (per run)? (Lean: app `dataDir` for the canonical copy, session
  artifacts for per-run previews.)
