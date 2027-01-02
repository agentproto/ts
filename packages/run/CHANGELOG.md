# @agentproto/run

## 0.6.3

### Patch Changes

- Updated dependencies [32ef6af]
- Updated dependencies [c96b589]
- Updated dependencies [8a36b4a]
  - @agentproto/workflow-runtime@0.27.0

## 0.6.2

### Patch Changes

- @agentproto/workflow-runtime@0.26.1

## 0.6.1

### Patch Changes

- Updated dependencies [1ba82aa]
  - @agentproto/workflow-runtime@0.26.0

## 0.6.0

### Minor Changes

- 09f76cb: A session of an app can no longer ask the daemon for what would act outside the app. The daemon judges each call from the session itself; sessions that belong to no app are unchanged.

  - Refused: `config_set`; installing, updating or removing an app (`app_install`, `app_apply`, `app_resync`, `app_unapply`, `app_uninstall`, `app_data_purge`, `app_data_relocate`) or a harness; `mcp_import` and `skill_import`; what runs a command or starts an agent outside the app (`sandbox_exec`, `review_run`, `decision_run_review`, `decision_stage_escalate`, `policy_attach`, `policy_ack`, `llm_endpoint_start`, `inbound_watcher_start`, `terminal_start`, `terminal_input`, `created_tool_call`); `mcp_app_tool_call`; `session_migrate` and `session_continue_interrupted`; what opens the daemon to someone else (`remote_enable`, `tunnel_create`, `app_tunnel`, `pair_offer`, `pair_confirm`, `join_token_create`, `device_offer`, `app_link_mint`); `conversation_export` and `conversation_locate`; the `desktop_conversation_*` tools; the `*_driver` tools; and `maintain_run` (except for the maintenance app shipped with the daemon: a copy installed from another directory is refused too).
  - `workflow_run_file` runs only the workflows the app declares in its manifest. A run started by a session of an app belongs to that app, and every tool that takes a `runId` (and `workflow_list`) only reaches that app's runs. A run of an app that is no longer installed cannot be retried.
  - Cron jobs made by a session of an app cannot run a command, and the agents they start are held in the app's directories. They cannot start a workflow: such a job must be replaced by one that starts an agent. Such a session only sees, changes, fires or deletes its own app's jobs. This also applies to jobs that already exist. The app is recorded on the job, so it holds after the session's record is erased; a job made earlier by a session whose record is gone no longer runs and must be created again.
  - `app_run` only runs the session's own app, and `app_status` and `app_stop` only reach that app's runs. `app_run`, `workflow_start` and `workflow_run_file` accept only a `cwd` the session can read, `workflow_start` only an `appRunId` of the app, and `workflow_publish` only a destination it can write.
  - `agent_start`, called by the session or by one of its cron jobs, accepts only sessions of the app where it names one (`parentSessionId`, `succeeds`, `resumeSessionId`, `resumeFrom`, `attach`), by their id. An agent started by a cron job always has the app recorded on the job.
  - The tools that run a conversation between agents (`conversation_open`, `conversation_run`, `conversation_turn`, `conversation_status`, `conversation_cancel`, `conversation_close`) only reach the ones sessions of the app started. One started before this version is reached by the user's own sessions only.
  - `session_rename`, `session_set_pinned`, `session_unarchive`, `session_mark_completed`, `session_queue_promote`, `session_role_refresh`, `session_role_watch`, `session_artifact_add` and `session_artifact_pin` only change sessions of the app, named by their id.
  - `fetch_page` reads public addresses only for these sessions, redirects included.
  - The daemon's own directory is closed to these sessions wherever it is, also when it, or a directory in it, is a link to another disk. Only the programs and settings an agent needs to start are read there, and the session's own directories.
  - A workflow run records the app of the session that started it (`RunLauncher.appBoundary`), so its tool steps stay judged for that app for as long as the run lives.

  The page of an app still calls the tools its `ui.tools` lists.

  The other session tools, `conversation_read` included, are not scoped by this change.

  A workflow run started from a file belongs to the app that declares that file, also when two installed apps have a workflow of the same id: its agents are then held in that app's directories, and its default `cwd` is the app's.

  An A2A task whose session ended without finishing a turn is now reported failed, not completed.

  The address check of outgoing webhooks is stricter.

### Patch Changes

- 0f021e5: Workflow tool steps: the allow list and the profile of the session that started a run no longer refuse the steps of a workflow an installed app declares (started through `app_call`, `workflow_run_file` or a step of another run). An app's own agent, whose allow list leaves its app's step tools out on purpose, can run its app's workflows again; the step is reported in the daemon log. The allowance is bound to the workflow as the app was installed: `app_install` records a digest of each declared workflow, and a declared file rewritten in place since (or an app installed before this release) is judged as a workflow the session supplied until the app is installed again. The deny list, explicit refusals and written rules still refuse a step of a declared workflow. A starting session that is gone no longer fails the next step of a declared workflow; the refusals it carried still apply, and so does its deny list, which a run's launcher now keeps (`RunLauncher.denyTools`), including a run started from a step of another run. A workflow file the session supplied that no installed app declares, including one written into an app's directory, is still refused by the allow list and the profile. For every workflow tool step, declared or not, an app tool reachable under several names (`app_tool_call`, its target, its id) is now refused when the deny list names any one of them; before, denying one name let the step through under another.
- Updated dependencies [dba8709]
- Updated dependencies [d5d564c]
- Updated dependencies [57c159d]
  - @agentproto/workflow-runtime@0.25.0

## 0.5.0

### Minor Changes

- c73eaa8: In `app_call`, the calling app is proven by its call token.

  A valid call token (header `x-agentproto-app-call` on `/mcp`) names the calling app: `callerAppId` becomes optional with a token, and a different value is refused. A token that is malformed, unknown, expired or from another daemon is refused, never read as no token. A step of a workflow calls as the app that owns the workflow file. Without either, `callerAppId` is a declaration: it is counted and written once per pair of apps (without the content of the call), and the operator-only setting `tools.appCallDeclared` (`report` by default, `on`) refuses it.

  The session behind a token stays behind the run the call starts, at any depth of calls: its explicit refusals and the rules written for it judge the provider's tools as if it called them, and its own refusal of `app_call` applies to the call.

  The provider's tools are told the calling app by `AGENTPROTO_CALLER_APP_ID` and `AGENTPROTO_CALLER_APP_PROVED`, always set by the daemon (empty when no app called), and `WorkflowRun` gains an optional `callerApp` field (`{ appId, proved }`); a record without it reads as before. The token is never written to the run, the journal, an error or the provider.

- eaeb5b9: A session started by another session inherits the explicit tool refusals of its launchers, read at each call along the chain the written rules use, with a copy taken at the start that survives a restart and a gone launcher. The new `tools.inheritDeny` setting (`report` by default, `on`; operator only) decides whether the refusal is enforced or only reported once per session and tool. A session records the launcher the daemon attested apart from its lineage parent, and a workflow run keeps what each launcher inherited apart from its own refusals (`RunLauncher.inheritedDenyGrants`), applied under the same setting.
- 547196b: A workflow run keeps the sessions that started it (`WorkflowRun.launchers`, with their proof level and the explicit tool refusals they carried), and each tool step is judged for each of them when it runs. A retry or a resume reads the list written with the run and adds the session that retried; an agent step starts its session with the same refusals; an app tool step whose driver asks for them receives the call token and the session. A run no session started behaves as before.

### Patch Changes

- Updated dependencies [19245c8]
- Updated dependencies [957b861]
- Updated dependencies [933276c]
- Updated dependencies [0de520a]
  - @agentproto/workflow-runtime@0.24.0

## 0.4.2

### Patch Changes

- @agentproto/workflow-runtime@0.23.2

## 0.4.1

### Patch Changes

- @agentproto/workflow-runtime@0.23.1

## 0.4.0

### Minor Changes

- ad4c471: Repo maintenance and session gc, three changes:

  - `maintain_run` takes `models` (`review.small` / `review.large` -> model or `{ model, profile? }`) and `agentproto maintain` takes `--review-model-small`, `--review-model-large` and `--review-profile`: the reviewer models go in at the workflow's `input` layer, so they win over a repo's `agentproto.json` `models` pin. When such a pin (or the daemon config `models`) masks a requested `reviewPreset`, `model_roles` returns `presetShadowed`, `maintain_run` lists it per repo, the CLI prints it and the run's report says so. The maintain workflow gains `reviewProfileSmall` / `reviewProfileLarge` inputs.
  - `workflow_run_file` takes `concurrencyGroup` + `concurrencyLimit`: runs over the cap are created at once with the new run status `queued` and start oldest first as running ones end (cancellable; a daemon restart fails them). Every maintain run uses the `maintain` group with config `maintain.concurrency` (default 2), so `maintain_run { all: true }` no longer starts every repo at once.
  - `session_gc` takes `wait: false` / `waitMs` and answers with a `jobId`, polled with the new `session_gc_status`. Archive mode no longer re-archives rows that are already archived.

- 4d6b4c5: Repo maintenance survives restarts, partial failures and stale clones.

  - `branch_gc` without `base` fetches the remote first, then compares against its default branch (`origin/HEAD`, else an existing `origin/main` or `origin/master`); a repo with none fails with a clear `no base` reason (`BranchGcBaseUnresolvedError`) instead of a raw `rev-parse` error.
  - `branch_gc` holds every `remote` ref (`stale-remote-refs`) when the base remote's fetch failed, or was skipped (new `fetch: false` / `--no-fetch`) and FETCH_HEAD records no fetch of that remote within `maxFetchAgeHours` (default 24, also `--max-fetch-age-hours`). The plan reports it in `remoteFreshness`, and apply re-checks it before any upstream delete.
  - The `maintain` workflow keeps going when the branch or checkpoint plan fails (e.g. a refused `ls-remote origin`): the worktree gc and the report still run, the dependent verify/apply calls are skipped, and the report opens with a "Partial failures" section (also the run output's `failures`).
  - Workflows can set `resumeOnRestart: true`; the runner retries a run of such a workflow that a daemon restart interrupted at the next boot (completed steps replay from the journal). `maintain` opts in.

### Patch Changes

- Updated dependencies [4d6b4c5]
- Updated dependencies [f60fb39]
- Updated dependencies [d16db37]
  - @agentproto/workflow-runtime@0.23.0

## 0.3.0

### Minor Changes

- 1f73d44: Add the AIP-58 generic run record. `RunRecord` models the spec's run resource (`kind` workflow, app, routine or tool, `ref`, `input`, `parentRunId` and `rootRunId`, `steps`, `runner.hostId`, `spend`, `output`, `artifacts` with sha256) stored at `<runsRoot>/<runId>/run.json`. `createRunRecord`, `readRunRecord`, `updateRunRecord`, `listChildRunRecords` and `addRunArtifact` write atomically, validate on read, refuse illegal status transitions and edits to a terminal run, make a child inherit its parent's `rootRunId`, and compute an artifact's sha256 from the file. `WorkflowRun` and the existing exports are unchanged.
- 6fd1662: The run event log accepts namespaced event types `<ns>:<name>` (for example `acme:order-shipped`) next to the closed `run.*` / `step.*` set, so a host or an app can record its own domain events in a run's log instead of hiding them in a `step.output` payload. The namespaces `run`, `step`, `aip` and `agentproto` are reserved and `append` refuses them with a clear error, as it refuses a malformed type. Namespaced events are observation only and are returned by `list()` and `readRunEvents()` in `seq` order. Behavior change: `append` used to accept any string as a type and now throws on a type that is neither in the closed set nor a valid non-reserved namespaced type. The runner no longer appends its non-spec `run.steps-finalized` event when it corrects stuck steps at boot; the persisted run file carries the correction.
- b527dc7: Resume suspend steps on matching resume.on events and honour timeout_ms

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [7982001]
- Updated dependencies [0223ee2]
- Updated dependencies [b527dc7]
  - @agentproto/workflow-runtime@0.22.0

## 0.2.8

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [d4fc593]
  - @agentproto/workflow-runtime@0.21.6

## 0.2.7

### Patch Changes

- @agentproto/workflow-runtime@0.21.5

## 0.2.6

### Patch Changes

- @agentproto/workflow-runtime@0.21.4

## 0.2.5

### Patch Changes

- @agentproto/workflow-runtime@0.21.3

## 0.2.4

### Patch Changes

- @agentproto/workflow-runtime@0.21.2

## 0.2.3

### Patch Changes

- Updated dependencies [57396eb]
  - @agentproto/workflow-runtime@0.21.1

## 0.2.2

### Patch Changes

- Updated dependencies [0380c2b]
  - @agentproto/workflow-runtime@0.21.0

## 0.2.1

### Patch Changes

- @agentproto/workflow-runtime@0.20.3

## 0.2.0

### Minor Changes

- 89e3acc: Extract the AIP-58 run substrate into the new `@agentproto/run` package. The per-run workspace, the append-only event log, the on-disk run store, the file-backed step cache, and the pure run-record types now live there; `@agentproto/runtime` depends on the package and re-exports the same public names.
- 89e3acc: Extract the AIP-58 run substrate into the new `@agentproto/run` package: the per-run workspace layout, the append-only event log, the on-disk run store, the file-backed step cache, and the pure run-record types. `@agentproto/runtime` depends on the package and re-exports the same public names, so existing consumers keep working.

### Patch Changes

- @agentproto/workflow-runtime@0.20.2
