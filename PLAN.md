# PLAN: Workflow Definition Registry + Cron↔Workflow Attachment

Planning-only deliverable. No code is written, committed or pushed in this
session. Verification for each PR is targeted (`pnpm --filter … test`,
`check-types`, `check:runtime-freeze`), per `AGENTS.md`.

## 1. Objective and scope

Workflow **runs** are already first-class (`workflow_start`, `workflow_status`,
`workflow_list`, `workflow_cancel`, `workflow_retry`, REST under `/workflows`).
Workflow **definitions** have no central surface: there is no way to list what
workflows exist across a workspace, its installed apps and daemon-created
files; `routine-registrar.ts` cannot resolve a `target.workflow` `inline` or
registry ref because there is no registry; and crons cannot declaratively
attach to a definition or report which definitions are cron-attached.

This plan adds:

1. a discovery-backed **definition registry** (index, not a second source of
   truth);
2. a validated, backward-compatible **cron → workflow attachment**;
3. **visibility** of attachments from both the definition and the cron side;
4. authoring/lifecycle surfaces so definitions can be created, registered,
   enabled/disabled and run by ref.

Out of scope for the core PRs: a registry UI, a workflow catalog/store,
activating `WORKFLOW.md`-declared routines/triggers, and renaming the existing
run tools.

## 2. Verified current state

| Concern | Verified fact |
|---|---|
| Cron actions | `CronAction` union is `command \| agent \| prompt-session \| tool` (`packages/runtime/src/automation/cron-scheduler.ts:92-137`). `tool` is the universal escape hatch into `dispatchTool`; the others are sugars over it. |
| Self-scheduling guard | `isSelfSchedulingTool` blocks dispatcher jobs from invoking self-scheduling verbs; the refine currently matches `cron_*`, `create_*`, `delete_*` prefixes. |
| Routine bridge | `routine-registrar.ts`: `reconcile`, `trigger`, `setAppRoutineEnabled`, `list`, `eventBindings`; `JOB_LABEL_PREFIX="routine:"`; `scanRoutineFiles` reads `<workspace>/.routines/<id>/ROUTINE.md`; `RoutineDispatchTool { tool, inputs }`. `target.workflow` resolves a bundled app `ref` first, then a relative `file`; `inline` and registry refs have no resolver. |
| Workflow tools | `workflow_start / workflow_run_file / workflow_status / workflow_list / workflow_cancel / workflow_retry` operate on **runs** only (`orchestration/orchestration-tools.ts; workflow_list` ~1459). `workflow_list` returns run rows, not definitions. |
| App workflows | `@agentproto/app` `emitApp` writes `<appDir>/.agentproto/workflows/<id>/WORKFLOW.md` (`packages/app/src/emit.ts:193-200`); `loadApp` reads APP.md `workflows: [{id,path}]`; the daemon persists `InstalledApp.workflows` in `~/.agentproto/apps.json` (`packages/runtime/src/apps/registry.ts:98`); `resolveOwningApp` / `resolveAppToolsForWorkflow` resolve by workflow id or WORKFLOW.md path (`packages/runtime/src/apps/tools.ts:339-530`). |
| `app-tools.ts` | `packages/runtime/src/tunnels/app-tools.ts` registers `app_tunnel`; it does **not** discover workflows. |
| Workspace workflow convention | `.workflows/<id>/WORKFLOW.md` is already used by `workflow_run_file` examples and producers (`packages/runtime/src/git/maintain-run-tool.ts:224`, `packages/cli/src/commands/steward.ts:332`); `.agentproto/workflows/<id>/WORKFLOW.md` also exists in producers. |
| AIP-15 | `WorkflowDefinition` (`packages/workflow/src/types.ts`) carries `name,id,description,version,entry?,inputs,outputs,result?,steps,start?,suspendable?,triggers?,routines?:RoutineRef[],requires?,approval?`. `RoutineRef` = ref/file/inline. `routines` is the decoupled replacement for `kind:"schedule"`. |
| AIP-41 | `ROUTINE.md` schema (`packages/routine/src/schema.ts`); `target` = tool/agent/workflow/action; `target.agent.harness`. |
| Registry pattern to reuse | `workflow-tool-registry.ts` synthesizes passthrough `ToolHandle`/`DriverHandle` pairs around `dispatchTool` — the same “declare once, resolve centrally” pattern this plan applies to definitions. |
| Registration points | `tools/daemon-tool-names.generated.ts` (`cron_create:125`, `cron_update:130`, `workflow_list:377`, `workflow_start:381`), `tools/tool-profiles.ts` (`cron_create:241`, `cron_update:246`, `workflow_list:547`, `workflow_start:551`), `permissions/permissions.ts` (`:109` similar-surface group, `:184` cron/REST surfaces), `tool-docs/*`, `index.ts` wiring (~3832 `listRegisteredToolIds`, ~3860 registration, ~4080–4180 registrar wiring). |
| Freeze budget | `scripts/runtime-freeze-baseline.json` caps exact line counts for `cron-scheduler.ts` (1641), `orchestration-tools.ts` (3089), `index.ts` (7267), `http-server.ts` (9199), `apps/tools.ts` (4604), `config-schema.ts` (3444). `scripts/check-runtime-freeze.mjs` requires `n <= cap`, fails a stale entry, and a baseline may only go down. |
| De-facto workflow registry | Installed apps’ `a.workflows` in `AppRegistry`, plus the `app_call` allowlist on `exposes.workflows` / `AppRequirement`. There is no saved-workflow registry and no builtin workflow set. |

## 3. Design decisions

1. **Definitions stay on disk; the registry is an index.**
   `WORKFLOW.md` remains authoritative. The daemon persists only an index plus
   explicit registrations/overrides. Listing parses frontmatter; it must never
   import `entry.mjs` (that executes code). `loadWorkflowHandle` is used only
   by an explicit `validate: true` read.

2. **One global daemon registry, provenance per record.**
   Like `apps.json`, it serves every workspace. Each record carries
   `workspaceSlug`, `appId`, `alias`. Refs disambiguate.

3. **Scopes and precedence.**
   - `workspace`: `<workspaceRoot>/.workflows/<id>/WORKFLOW.md` (primary), plus
     `<workspaceRoot>/.agentproto/workflows/<id>/WORKFLOW.md` for existing
     producers.
   - `app`: installed app bundles `<appDir>/.agentproto/workflows/<id>/WORKFLOW.md`
     via `InstalledAppRecord.workflows`.
   - `created`: `~/.agentproto/workflows/<id>/WORKFLOW.md`.
   - `registered`: an explicit absolute path registered with `reg:<alias>`.
   - `builtin`: reserved; no real source yet.

   Bare-id precedence is `workspace > app > created`; first wins and every
   shadowed candidate is recorded in `shadowed` and warned about. Explicit
   prefixes (`app:`, `ws:`, `reg:`) pin a scope. Nothing is ever silently
   merged.

4. **Ref grammar.**
   - `<id>` — bare id; resolves by the precedence above.
   - `app:<appId>/<id>` — pin to an installed app’s declared workflow.
   - `ws:<id>` — pin to the current workspace; `ws:<workspaceSlug>/<id>` is the
     explicit multi-workspace form.
   - `reg:<alias>` — an explicitly registered external path.
   - `builtin:<id>` — reserved; resolving it returns `invalid-prefix`.
   - `file:<abs path>` / plain path — **not** a registry ref; stays on the
     existing `workflow_run_file` path channel.

5. **Direct cron attachment is input-only and normalizes to the existing
   dispatch shape.**
   MCP/CLI accept `kind:"workflow"` with a ref, input, cwd, workspace, cache
   and concurrency fields. At create/update time the ref is resolved and the
   job is persisted as the existing
   `{ kind:"tool", tool:"workflow_run_file", inputs:{ path, input, cwd, … },
   workflowRef: record.ref }`. `workflowRef` is metadata for the join and a
   future re-resolve; older daemons ignore it and older jobs parse unchanged.

6. **Agent attachment is derived, not injected.**
   An agent that “launches a workflow” is an agent whose AIP-42 manifest
   declares `workflows: [...]` (`packages/agent/src/types.ts:159`). A cron
   targeting that agent by label/session is joined to those definitions via
   `meta.agentManifestPath`. No prompt rewriting and no claim that the workflow
   actually ran.

7. **One execution path.**
   Both cron and routine attachments lower to
   `dispatchTool("workflow_run_file", { path, input, cwd, … })`, matching
   `routine-registrar.ts:128`. No second scheduler or execution engine.

8. **Naming.**
   Add `workflow_definition_list`, `workflow_definition_get`,
   `workflow_definition_rescan`; keep `workflow_list` as runs. Run-tool
   renaming is a separate, optional breaking PR at the end.

9. **Attachment is a join, not a persisted linkage.**
   “Which workflows are cron-attached?” is computed from the cron table,
   routine manifests and agent manifests. There is no new persisted link to
   keep in sync.

10. **Freeze budget first.**
    Because the runtime freeze caps exact line counts, PR0 extracts existing
    code before any feature PR grows a frozen file. New runtime files go under
    a subfolder (`packages/runtime/src/workflows/`), never as a new flat
    `packages/runtime/src/*.ts`.

## 4. Types and schemas

### 4.1 `@agentproto/workflow` registry types (PR1)

```ts
type WorkflowScope = "workspace" | "app" | "created" | "registered";

interface WorkflowRef {
  id: string;
  path: string;            // absolute WORKFLOW.md path
  scope: WorkflowScope;
  appId?: string;          // when scope === "app"
  workspaceSlug?: string;  // when scope === "workspace"
  alias?: string;          // when scope === "registered"
  version?: string;
  description?: string;
  shadowed?: { id: string; scope: WorkflowScope; path: string }[];
}

interface WorkflowRegistryEntry extends WorkflowRef {
  definition?: WorkflowDefinition; // lazily loaded, only with validate:true
  error?: string;                  // parse/validate failure captured, not thrown
}

interface WorkflowIndex {            // persisted ~/.agentproto/workflows.json
  version: 1;
  scannedAt: string;                 // ISO
  entries: WorkflowRef[];
  registered?: { ref: string; alias: string; path: string;
                 workspaceSlug?: string; addedAt: string; updatedAt: string }[];
  overrides?: Record<string, { enabled?: boolean; tags?: string[];
                               updatedAt: string }>;
}

class WorkflowRefError extends Error {
  code: "not-found" | "ambiguous" | "invalid-prefix" | "app-unbundled" | "disabled";
  ref: string;
  candidates?: WorkflowRegistryEntry[];
}
```

### 4.2 Runtime record and attachment types (PR2)

```ts
type WorkflowSourceKind = "app" | "workspace" | "created" | "registered" | "builtin";

interface WorkflowDefinitionSource {
  kind: WorkflowSourceKind;
  appId?: string;
  workspaceSlug?: string;
  workspaceRoot?: string;
  alias?: string;
}

type WorkflowAttachmentVia = "direct" | "routine" | "agent";

interface WorkflowAttachment {
  kind: "cron" | "routine" | "agent";
  via: WorkflowAttachmentVia;
  jobId?: string;
  routineId?: string;
  agentRef?: string;
  label?: string;
  schedule?: string;
  active: boolean;
  expiresAt?: string;
}

interface WorkflowDefinitionRecord {
  ref: string;
  id: string;
  name?: string;
  description?: string;
  version?: string;
  path: string;
  dir: string;
  source: WorkflowDefinitionSource;
  enabled: boolean;
  sha256: string;
  size: number;
  mtime: string;
  tags: string[];
  stepCount?: number;
  inputs?: unknown;
  outputs?: unknown;
  declaredRoutines?: unknown[];
  declaredTriggers?: unknown[];
  exposedBy?: string[];
  aliases?: string[];
  loadError?: string;
  attachments: WorkflowAttachment[];
}
```

### 4.3 Cron schema (PR5)

Input-only type:

```ts
type CronActionWorkflowInput = {
  kind: "workflow";
  workflow: string;                    // registry ref or bare id
  input?: Record<string, unknown>;
  cwd?: string;
  workspaceSlug?: string;
  cacheKey?: string;
  concurrencyGroup?: string;
  concurrencyLimit?: number;
};
```

Persisted shape:

```ts
type CronActionTool = {
  kind: "tool";
  tool: string;
  inputs?: Record<string, unknown>;
  /** Set when this job was attached to a registry workflow. */
  workflowRef?: string;
};
```

The persisted `CronAction` union does **not** gain `kind:"workflow"`; the
schema accepts it as input and normalizes before storage. A Zod refinement
rejects an unresolved, ambiguous or disabled ref at create/update time.

### 4.4 Routine schema (PR6)

`target.workflow` keeps `ref` / `file` / `inline`, and gains an optional `id`
resolved through the registry. No shape removal (non-breaking).
`RoutineTargetOptions` gains
`resolveWorkflowRef?: (ref: string) => string | undefined`.

## 5. PR breakdown

Each PR is independently green on its targeted checks and lists its
dependencies.

### PR0 — Freeze-budget extraction (no behavior change)

**Files**
- New `packages/runtime/src/automation/cron-action.ts`: move `CronAction`,
  `CronJob`, `CronRun`, `CronUpdate`, `CronNotify`, `CronRunOutcome`,
  `isSelfSchedulingTool`, `normalizeCronAction`. `cron-scheduler.ts` imports and
  re-exports them.
- New `packages/runtime/src/workflows/orchestration-tools.ts`: move the
  `workflow_*` / `run_*` registration block
  (`orchestration-tools.ts:997-1473`) into `registerWorkflowTools(server, opts)`.
- New `packages/runtime/src/workflows/subsystem.ts`: move the routine-registrar
  / cron / workflow-runner wiring currently in `index.ts` into one factory
  returning `{ cronScheduler, routineRegistrar, workflowRunner, workflowRegistry }`
  (the last added in PR2).
- New `packages/runtime/src/http/routes/dispatch-automation.ts`: move the three
  route dispatch calls (`handleRoutinesListing`, `handleWorkflows`,
  `handleRoutineDefs`) behind one `dispatchAutomationRoutes(req, res, path, opts)`.
- `scripts/runtime-freeze-baseline.json`: lower the cap for every shrunk file.

**Tests**
- No new behavior tests. Run existing targeted suites:
  `pnpm --filter @agentproto/runtime test src/__tests__/workflow-mcp-e2e.test.ts`
  `pnpm --filter @agentproto/runtime test src/__tests__/cron-mcp-parity.test.ts`
  `pnpm --filter @agentproto/runtime test src/__tests__/routines-http-routes.test.ts`
- `pnpm check:runtime-freeze`.

**Acceptance**
- Zero behavior change; freeze check passes with lowered caps.
- No new flat file directly in `packages/runtime/src`.

**Deps:** none.

---

### PR1 — `@agentproto/workflow` registry types + resolver

**Files**
- `packages/workflow/src/types.ts` — add the types above.
- New `packages/workflow/src/registry.ts` — `scanWorkflowScopes`,
  `resolveWorkflow`, precedence/collision handling, parse each `WORKFLOW.md`
  through the existing loader and capture errors per entry.
- `packages/workflow/src/index.ts` — export.

**Scope**
- `scanWorkflowScopes({ workspaceRoot, appWorkflows }) → WorkflowRef[]`.
- `resolveWorkflow(id) → WorkflowRegistryEntry | undefined`.
- Workspace scan skips symlinks that escape the workspace (`lstat` /
  `dirent.isSymbolicLink()`).
- Malformed files become `error`, never a throw.

**Tests**
- `packages/workflow/src/__tests__/registry.test.ts` — fixtures for each
  scope, precedence first-wins, `shadowed` candidates, malformed file captured,
  symlink skip.

**Checks**
- `pnpm --filter @agentproto/workflow test`
- `pnpm --filter @agentproto/workflow check-types`

**Acceptance**
- A workspace `.workflows` definition and an app-bundled definition both scan.
- Duplicate ids yield the precedence winner plus a populated `shadowed` list.
- A broken WORKFLOW.md is listed with `error`, not a crash.

**Deps:** none.

---

### PR2 — Runtime `WorkflowRegistrar` (index + sources)

**Files**
- New `packages/runtime/src/workflows/types.ts` — record/filter/attachment types.
- New `packages/runtime/src/workflows/sources.ts` — `collectAppSources`,
  `collectWorkspaceSources`, `collectCreatedSources`,
  `collectRegisteredSources`; dedupe by `realpath`; first canonical ref wins,
  rest become `aliases`.
- New `packages/runtime/src/workflows/registry.ts` —
  `createWorkflowRegistry({ appRegistry, workspacesConfig, statePath?, now? })`.
- New `packages/runtime/src/workflows/__tests__/{sources,registry}.test.ts`.

**Scope**
- Owns `~/.agentproto/workflows.json` (`version:1`, `scannedAt`, `entries`,
  `registered`, `overrides`).
- `reconcile()`, `list(filter?)`, `get(ref, {validate?})`, `resolve(refOrId)`,
  `rescan(scope?)`, `register`, `unregister`, `setEnabled`.
- Parse with `parseWorkflowManifest`; never `loadWorkflowHandle` unless
  `validate: true`.
- `stepCount` counts nested map/loop/parallel/branch bodies; `sha256` of source
  bytes.
- `enabled:false` excludes a record from bare-id resolution but keeps it
  listable/gettable.
- Corrupt state is reported and treated as empty with a `.bak`; writes are
  tmp+rename, matching `apps/registry.ts`.
- Attachments are empty in this PR; the field exists so PR7 only fills it.
- App `dirMissing` becomes `loadError`, not a silent drop.

**Checks**
- `pnpm --filter @agentproto/runtime test -- workflow-registry sources`
- `pnpm --filter @agentproto/runtime check-types`

**Acceptance**
- Reconcile persists and is idempotent.
- App bundle discovery, workspace scope, created scope and registered paths all
  list with correct `source`.
- A duplicate id resolves by precedence and records `shadowed`.
- Corrupt state does not crash the daemon.

**Deps:** PR1.

---

### PR3 — Read surfaces: MCP + REST + CLI

**Files**
- `packages/runtime/src/workflows/orchestration-tools.ts` —
  `workflow_definition_list`, `workflow_definition_get`,
  `workflow_definition_rescan`.
- `packages/runtime/src/tool-docs/workflows.ts` — documentation; explicitly
  says definitions, not runs.
- `packages/runtime/src/tools/daemon-tool-names.generated.ts` —
  `pnpm --filter @agentproto/runtime gen:daemon-tool-names`.
- `packages/runtime/src/tools/tool-profiles.ts` and
  `packages/runtime/src/permissions/permissions.ts` — register the new ids.
- New `packages/runtime/src/http/routes/workflow-defs.ts` —
  `GET /workflow-definitions`, `GET /workflow-definitions/:ref`,
  `POST /workflow-definitions/rescan`.
- `packages/runtime/src/http/routes/dispatch-automation.ts` — dispatch.
- `packages/cli/src/commands/workflow.ts` and `packages/cli/src/cli.ts` — new
  subcommands/help.

**Scope**
- `workflow_definition_list`: compact by default
  (`ref/id/name/description/version/source/enabled/attached/stepCount/tags/loadError`);
  `full:true` adds `path/inputs/outputs/declaredRoutines/declaredTriggers/attachments`.
  Filters: `workspace`, `appId`, `source`, `enabled`, `attached`, `q`,
  `limit` (max 200), `cursor`.
- `workflow_definition_get`: `ref`, `validate?: boolean`.
- `workflow_definition_rescan`: returns `{ added, changed, removed }`.
- REST path is deliberately `/workflow-definitions`, **not**
  `/workflows/definitions`, to avoid colliding with the existing
  `GET /workflows/:id` run route.
- CLI: `agentproto workflow definitions …` and
  `agentproto workflow definition <ref> …`; `workflow list` remains runs.

**Tests**
- New `workflows/__tests__/workflow-defs-route.test.ts` — list/get,
  URL-encoded ref, 404, non-collision with `/workflows/:id`.
- New `workflows/__tests__/workflow-defs-list.test.ts` — compact vs full,
  filters, output shape.
- Extend the cron/MCP parity pattern so every new tool id is present in
  generated names, profiles and permissions.
- `packages/cli/src/__tests__/workflow-cmd.test.ts` — help/dispatch.

**Checks**
- `pnpm --filter @agentproto/runtime test workflow-defs workflow-definition`
- `pnpm --filter @agentproto/cli test workflow`
- `check-types` for both packages.

**Acceptance**
- Both an installed-app workflow and a `.workflows` workflow list with the
  correct `source`.
- `workflow_definition_get` with `validate:true` reports `loadError` instead of
  throwing.
- No run surface changes.

**Deps:** PR2.

---

### PR4 — Daemon wiring

**Files**
- `packages/runtime/src/index.ts` — construct the registry deps; boot
  reconcile; register tools/routes; expose status in daemon health.
- `packages/runtime/src/workflows/subsystem.ts` — add `workflowRegistry` to the
  factory return.

**Scope**
- Use the existing forward-reference box pattern (`index.ts:3795+`).
- Register the registry’s tools once, next to `workflow_*`.
- A failed reconcile is logged and leaves the daemon running with an empty
  index, matching `routineRegistrarBox` resilience.

**Tests**
- Targeted runtime boot test asserts the registrar is present and
  `workflow_definition_list` returns a seeded workspace fixture.

**Checks**
- `pnpm --filter @agentproto/runtime test -- workflow-registry boot`
- `pnpm --filter @agentproto/runtime check-types`

**Acceptance**
- Daemon boots with the registry wired; health/list shows entries.
- No behavior change when the registry is empty.

**Deps:** PR3.

---

### PR5 — Direct cron attachment + migration

**Files**
- `packages/runtime/src/automation/cron-action.ts` — add `workflowRef?: string`
  on the tool action and the input-only workflow type.
- `packages/runtime/src/automation/cron-scheduler.ts` — fire branch beside
  `kind:"tool"`; resolve via injected `resolveWorkflowRef`, then
  `dispatchTool("workflow_run_file", { path, input, cwd, … })`. Resolution or
  dispatch failure emits the normal `cron:failed` event.
- New `packages/runtime/src/workflows/cron-bridge.ts` — validate/normalize
  input `kind:"workflow"` to the persisted tool action; re-normalize on
  `cron_update`.
- `packages/runtime/src/orchestration/orchestration-tools.ts` (or the extracted
  workflow/cron tool module) — `cronActionSchema` accepts the workflow input
  variant; `cron_create` description updated.
- `packages/cli/src/commands/cron.ts` — `--workflow <ref>`, `--input-json`,
  `--cwd`; mutually exclusive with `--command` / `--harness` / `--target-session`.
- New `packages/runtime/src/workflows/migrate-crons.ts` and CLI
  `agentproto workflow migrate-crons [--apply] [--json]`.

**Scope**
- `cron_create({ action:{ kind:"workflow", workflow:"ws:daily-report", input:{…} } })`
  validates at create/update and persists the lowered tool action with
  `workflowRef`.
- Fire still runs the persisted path; `workflowRef` is metadata.
- Migration reads every job with `tool === "workflow_run_file"`, resolves
  `inputs.path` uniquely, and reports
  `would-annotate | already | unresolved | ambiguous`. `--apply` uses
  `cronScheduler.update(jobId, { action: { ...action, workflowRef } })`, only
  adding metadata. Idempotent; no boot-time rewrite.
- Extend `isSelfSchedulingTool` to refuse `workflow_create` /
  `workflow_delete` (they match neither `cron_*` nor `create_*`/`delete_*`).

**Tests**
- New `cron-workflow-target.test.ts` — refs resolve and lower correctly;
  unknown/ambiguous/disabled refused; legacy kinds untouched.
- Extend `cron-mcp-parity.test.ts` — MCP schema accepts `kind:"workflow"`;
  CLI `--workflow` produces the identical payload.
- Extend `cron-http-routes.test.ts` — `POST /cron` accepts/rejects the new
  input.
- New `migrate-crons.test.ts` — dry run changes nothing, apply annotates once,
  second apply no-op, ambiguous skipped.

**Checks**
- `pnpm --filter @agentproto/runtime test cron-workflow cron-mcp-parity cron-http-routes migrate-crons`
- `pnpm --filter @agentproto/cli test cron`
- `check-types` for both.

**Acceptance**
- `cron add --workflow ws:daily-report --input-json '{…}'` creates a job that
  fires the workflow end-to-end.
- Old `cron-jobs.json` files load and fire unchanged.
- Migration is opt-in, idempotent, and only adds metadata.

**Deps:** PR4.

---

### PR6 — Routine `target.workflow` through the registry

**Files**
- `packages/runtime/src/automation/routine-registrar.ts` —
  `RoutineTargetOptions` gains `resolveWorkflowRef?`; the third AIP-41 arm uses
  it instead of throwing “no registry”.
- `packages/routine/src/schema.ts` / types — document/allow `id`; keep
  `ref`/`file`/`inline`.
- `routine-registrar.test.ts`.

**Scope**
- `target.workflow` `ref`/`file`/`inline`/`id` all resolve through the
  registrar.
- Unresolved targets fail reconcile with a clear message, consistent with other
  target failures; the job is not scheduled.
- Routine-generated jobs keep their existing `kind:"tool"` lowering — no
  signature churn, no delete/recreate, no lost run history.

**Tests**
- `routine-registrar.test.ts` — `target.workflow.ref` resolves; inline now
  passes; missing id fails reconcile; old “no registry” error still happens
  when no registry is wired.

**Checks**
- `pnpm --filter @agentproto/runtime test routine-registrar`
- `pnpm --filter @agentproto/runtime check-types`

**Acceptance**
- A routine with `target.workflow.id` schedules.
- An inline workflow now passes instead of erroring.
- A missing id fails reconcile with a clear, actionable message.

**Deps:** PR4.

---

### PR7 — Attachment join and visibility

**Files**
- New `packages/runtime/src/workflows/attachments.ts` —
  `attachmentsFor(records, { cronJobs, routines, resolveAgentManifest })`.
- `packages/runtime/src/workflows/orchestration-tools.ts` — fill
  `attachments`/`attached`; add `workflowRef`/`workflowVia` to the `cron_list`
  projection.
- `packages/runtime/src/http/routes/cron.ts` and `workflow-defs.ts` — surface
  the join.
- New `attachments.test.ts`.

**Scope**
Rules per cron job:
1. `action.kind === "tool" && action.workflowRef` → `via:"direct"`.
2. `action.kind === "tool" && tool === "workflow_run_file"` → match
   `inputs.path` by normalized path (legacy/manual jobs).
3. `action.kind === "tool" && tool === "workflow_start"` → match
   `inputs.workflowId` only when it is a registry id.
4. Label `routine:<id>` → find that routine; if `target.workflow` resolves to a
   path/ref → `via:"routine"`.
5. `action.kind === "agent"` or `"prompt-session"` → resolve the target agent
   manifest (`action.agentId`/`agentPath`, or live session
   `meta.agentManifestPath` by label/session id) → `loadAgent(path).workflows`
   → resolve each through the registry → `via:"agent"`.

Also report `unregistered: [{ jobId, path }]` for jobs pointing outside the
registry, so nothing silently disappears. Agent-derived attachments are labeled
`via:"agent"` and never claim the workflow actually ran.

**Tests**
- `attachments.test.ts` — direct, legacy tool path, routine target,
  agent-declared workflow, unregistered path, dedup.
- Extend `cron_list` projection test.

**Checks**
- `pnpm --filter @agentproto/runtime test attachments cron`
- `pnpm --filter @agentproto/runtime check-types`

**Acceptance**
- A seeded cron targeting a definition shows `attached:true` + job id.
- An unattached definition shows `attachments: []`.
- A cron targeting an agent whose AGENT.md declares the workflow shows
  `via:"agent"`.
- Legacy jobs pointing outside the registry appear under `unregistered`.

**Deps:** PR5, PR6.

---

### PR8 — Authoring and lifecycle

**Files**
- New `packages/runtime/src/workflows/authoring.ts` — modeled directly on
  `packages/runtime/src/tools/create-tool-tool.ts`.
- `packages/workflow/src/manifest/index.ts` — add
  `renderWorkflowManifest(handle, body)`.
- `packages/app/src/emit.ts` — reuse `renderWorkflowManifest` instead of the
  private `toManifest` at line 294.
- `packages/runtime/src/workflows/orchestration-tools.ts` — `workflow_create`,
  `workflow_delete`, `workflow_register`, `workflow_unregister`,
  `workflow_set_enabled`; extend `workflow_run_file` with `workflow?: string`.
- `packages/runtime/src/http/routes/workflow-defs.ts` — `POST /workflow-definitions`,
  `DELETE /workflow-definitions/:ref`, `POST /workflow-definitions/register`,
  `POST /workflow-definitions/:ref/enabled`.
- `packages/cli/src/commands/workflow.ts` —
  `create|delete|register|unregister|enable|disable|run`.
- New `authoring.test.ts`; extend `workflow_run_file` tests.

**Scope**
- `workflow_create({ id, description, body?, steps?, inputs?, outputs?, tags?, force? })`
  writes `<workspace>/.workflows/<id>/WORKFLOW.md`, validated by
  `defineWorkflow` plus the AIP-15 id/frontmatter checks, so a created file is
  guaranteed `loadable`.
- `workflow_delete({ ref })` bounded like `create_tool`.
- Guards: AIP-42 `actions.granted:["create_workflow"]` via
  `assertActionGranted` (never caller-supplied identity), authoring marker
  `.authoring.json`, 1 h minimum lifetime, 5 deletes/agent/day, lock file with
  dead-pid/TTL reclaim, refusal of ids owned by an installed app.
- `workflow_register` / `workflow_unregister` / `workflow_set_enabled` manage
  existing files. Registering grants no execution power beyond
  `workflow_run_file`; the caller session is recorded.
- `workflow_run_file` accepts `workflow` (ref/bare id), mutually exclusive with
  `path`; resolve through the registry and pass the resolved path/cwd to
  `startFromFile`. This is the “available → runnable” link.

**Tests**
- `authoring.test.ts` — no grant refused; foreign/hand-written file refused;
  force + marker; min lifetime; delete limit; lock reclaim; round-trip
  WORKFLOW.md parses back to the same handle; registry sees it immediately.
- `workflow_run_file` by ref: unique, ambiguous, disabled.
- `create-tool.test.ts` remains the reference for shared guards.
- CLI command tests.

**Checks**
- `pnpm --filter @agentproto/runtime test authoring workflow`
- `pnpm --filter @agentproto/cli test workflow`
- `check-types` for runtime, workflow and cli.

**Acceptance**
- An authorized agent creates a workflow that appears in
  `workflow_definition_list`, can be run by ref, and can be attached to a cron.
- An unauthorized caller and a cron job are both refused.

**Deps:** PR4, PR7.

## 6. Separate follow-up PRs

1. **Workflow registry panel** (`packages/apps/src/workflow-registry`, mounted
   in `packages/runtime/src/apps/builtin-apps.ts`, tools allowlisted like
   `STORE_UI_TOOLS`): list/detail, attach-to-cron button, enable/disable. Own PR
   because it is UI + app-catalog identity, not registry semantics.
2. **Workflow catalog / store** (`workflow-catalog.json`, `workflow-catalog/v1`,
   `agentproto workflow catalog build|verify`, remote sources): only if
   workflows become distributable artifacts. Needs its own source-pin/digest
   model.
3. **Activate `WORKFLOW.md`-declared `routines` / `triggers`.** Today they are
   dead schema. Needs a control-loop design (a workflow declares a routine that
   targets the workflow), an id-namespace rule, and idempotent reconcile. It is
   a semantic change to AIP-15/41, not a registry detail.
4. **`workflow.roots` config key** for scanning extra directories such as
   `.github/agentproto-workflows` without registering each file. Blocked on the
   frozen `config-schema.ts` budget.
5. **Breaking run-tool rename** (`workflow_list` → `workflow_run_list`, etc.)
   with deprecation aliases. Independent and last; not needed for the core
   goal.

## 7. Dependency order

```
PR0  freeze budget / extraction (no behavior change)
  └─ PR1  @agentproto/workflow registry types + resolver
       └─ PR2  runtime WorkflowRegistrar (index + sources)
            └─ PR3  read surfaces (MCP + REST + CLI)
                 └─ PR4  daemon wiring
                      ├─ PR5  direct cron attachment + migration
                      │    └─ PR7  attachment join / visibility
                      ├─ PR6  routine target.workflow via registry
                      │    └─ PR7
                      └─ PR8  authoring + lifecycle (after PR7 for visibility tests)
```

Green path: 0→1→2→3→4; then PR5 and PR6 in parallel; then PR7; then PR8.
Section 6 PRs are independent and not required for the core goal.

## 8. Cross-cutting checks for every PR

- `pnpm check:runtime-freeze` — frozen files must not grow; lower the baseline
  when they shrink.
- `pnpm --filter @agentproto/runtime check-types`; add
  `pnpm --filter @agentproto/cli check-types` and
  `pnpm --filter @agentproto/workflow check-types` when touched.
- Targeted test files only; no bare `pnpm test`, `pnpm build` or
  `pnpm check-types` at the root.
- `pnpm check:private-names`.
- `pnpm --filter @agentproto/runtime gen:daemon-tool-names` after adding MCP
  tools.
- Update `tool-docs/workflows.ts` and `tool-docs/cron.ts`; the family partition
  test fails otherwise.
- `pnpm changeset:ai` for `@agentproto/runtime`, `@agentproto/cli`,
  `@agentproto/workflow` when `src/**` changes; one frontmatter block.
- No commit or push in this planning session.

## 9. Risks and open questions

- **Id collisions across apps/workspaces** are real. The settled rule is
  precedence `workspace > app > created`, first wins, with `shadowed`
  candidates and a warning. Qualified refs are the escape hatch. If strict
  ambiguity is preferred later, it is a one-line policy flip in the resolver.
- **Agent “launches a workflow” is a declaration**, not an enforced runtime
  fact. The join labels it `via:"agent"` and never claims the workflow ran.
- **Disabling a definition** must not silently pause existing cron jobs.
  Recommended: `enabled:false` gates new resolution/attachment only; existing
  jobs keep firing and are flagged `attachedToDisabled`.
- **State vs derived data**: only explicit registrations and enabled/tag
  overrides are persisted; everything else is re-scanned. This keeps a moved
  app dir self-healing like `apps.json`’s repoint logic.
- **`entry.mjs` execution**: listing must never import it. Only an explicit
  `validate:true` load may execute/compile.
- **Cron schema duplication**: verify whether `http/routes/cron.ts` has a
  separate action schema before editing. If it does, extract one shared schema
  into `packages/runtime/src/automation/cron-action-schema.ts`.
- **Freeze budget**: PR0 must land first; every later edit to a frozen file
  needs an extraction or a net-zero edit.
- **AIP governance**: AIP-41 already describes a registry address in target
  resolution, so this can be framed as implementing an existing arm. Check the
  canonical prose before the first PR.
- **App dir moves / missing paths**: reuse `InstalledAppRecord.workflows`; on
  `dirMissing` mark `loadError` rather than dropping silently.

## 10. Contributors

| Session | Model | Contribution |
|---|---|---|
| `sess_c977233a` | `opencode/deepseek-v4.1-flash-free` | Complete registry-first plan: `@agentproto/workflow` types/resolver, runtime registrar, PR1–PR9, precedence and `workflow_definition_*` naming. |
| `sess_134d8687` | `opencode/subq-savant-1.4-free` | Freeze-budget extraction, runtime registry/record shape, ref grammar, input-only cron normalization + `workflowRef`, attachment join rules, migration, authoring/lifecycle. |
| `sess_a5c2ae3d` | `opencode/mimo-v2.6-flash-free` | Independent verification: AIP-15 schema/id rules, app `exposes.workflows`, REST route collision, runtime registry location, stale `app-tools.ts` correction. Plan truncated mid-sentence. |
| `sess_d024665f` | `opencode/deepseek-v4.1-flash-free` | Supervisor: repo verification, planner briefs, transcript extraction, correction of planner errors, merge and final `PLAN.md`. |
