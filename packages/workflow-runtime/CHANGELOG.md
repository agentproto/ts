# @agentproto/workflow-runtime

## 0.27.0

### Minor Changes

- c96b589: Agent cards can declare `metadata.agentproto.nativeTools: web-search`, keeping web search as the session's only built-in tool. Claude Code starts with `tools: ["WebSearch"]` (not `WebFetch`, files, shell or sub-agents), allows `WebSearch` in its settings so no permission prompt stops an unattended session, and keeps `strictMcpConfig: true`; every other harness refuses the mode with `native_tools_unenforceable`. The restriction stays with the session across restart, resume, continuation and handoff, and a child of a `none` session stays `none`. Older daemons refuse the new value as `agent_native_tools_invalid`.
- 8a36b4a: A workflow step whose agent says `model: auto` is resolved by the same selection as `app_run`: the first connected harness that is installed here and reads no model from its AGENT.md. The step then carries what `app_run` hands its spawn for that choice: the access profile (a candidate's own, or the one named by the default preset), the login or key (`auth`, resolved at session start like `agent_start.auth`), the preset's model and its turn-retry settings. They are `AgentRefResolution.access` / `.auth` / `.hostModel` / `.turnRetry`, applied only while the step spawns the adapter the host chose and never over a step's own `access`, `adapter`, `model` or `turnRetry` (a step's `turnRetry: null` opt-out is kept). A choice whose profile or login cannot be applied fails the step; nothing falls back to ambient auth or to another account. The choice is reported in the step's warnings. When no harness is usable the step fails with the same guidance as `app_run`. An unusable `model: auto` agent that no step is known to use (a workflow with a subworkflow step resolves every agent of the app) no longer fails the launch: only a step that uses it does (`AgentRefResolution.unavailable`). A step cannot try a candidate's start at compile time, so a candidate that is installed but fails to start is not replaced by the next one, as `app_run` does.

### Patch Changes

- 32ef6af: A tool step's `timeout_ms` is now the host call ceiling of its dispatch: `runTool` receives it and the tightest of it, the tool contract's `timeoutMs` and the driver's override wins, where before the step's value only bounded the step's wall clock and the contract's tighter bound cut the call underneath. That is how the repo-maintenance `maintain` workflow died at `worktreeGcPlan` with "tool 'worktree_gc' timed out after 30000 ms": its passthrough contract is fixed at 30 s. The workflow's `worktree_gc`, `branch_gc` and `sandbox_checkpoint_gc` steps (plans, the verify re-plan, the applies and the leftovers pass) now declare a 570 s ceiling of their own, under the workflow's 600 s run bound, so a `wait: true` plan finishes instead of failing.

## 0.26.1

### Patch Changes

- Updated dependencies [39bc96b]
- Updated dependencies [17ba0d3]
- Updated dependencies [4342c79]
- Updated dependencies [cdfb7cb]
  - @agentproto/driver@0.7.0
  - @agentproto/tool@0.9.5
  - @agentproto/workflow@0.10.0
  - @agentproto/corpus@1.0.12

## 0.26.0

### Minor Changes

- 1ba82aa: A `kind: gate` step of a workflow an installed app owns now receives the same host environment as its tool steps, including `AGENTPROTO_APP_DATA_DIR`, merged over the inherited environment of its subprocess. A gate script no longer has to fall back to writing inside the app's code directory. A workflow no app owns runs its gates exactly as before.

### Patch Changes

- Updated dependencies [fae136d]
- Updated dependencies [16ee026]
  - @agentproto/driver@0.6.2
  - @agentproto/tool@0.9.4
  - @agentproto/corpus@1.0.11
  - @agentproto/workflow@0.9.1

## 0.25.0

### Minor Changes

- dba8709: An agent card can now say that its agent has none of the coding agent's built-in tools, only the daemon tools it lists: `metadata.agentproto.nativeTools: none`, next to a `tools` list. The daemon starts Claude Code, Codex and OpenCode that way and refuses any harness, or any harness version, that cannot do it (`native_tools_unenforceable`). The setting stays with the session on a restart, a resume, a continuation and a handoff.
- d5d564c: A workflow `tool` step can be marked `optional: true` for a tool another app may provide. `app_install` no longer refuses a workflow whose only reference to a missing tool is from optional steps: it adds a warning naming the tool and the workflow, and still refuses when any required step cites the tool. When the step starts, the daemon checks that the tool is registered at that moment; if it is not, the step succeeds with `{ "unavailable": true, "tool": "<id>" }`, is not cached, and the workflow continues. Only absence is tolerated: a tool error, a refused session or approval, a timeout or a daemon that is not ready fails the step. `optional` must be a boolean on a `tool` step.
- 57c159d: A WORKFLOW.md `approval` step now follows its `on_approve`, `on_reject` and `on_timeout` fields (AIP-15); they were ignored without a warning. `on_approve` and `on_reject` take `next: <later step>` or `next: $end`, which ends the workflow and skips the remaining steps. `on_timeout` takes `cancel`, `continue` or a later step. A value that is not supported is refused when the workflow is loaded, so a workflow that carried one and ran before may now need a fix. An approval step without any of these fields behaves as before: after a rejection or a timeout, the run goes on with the next step.

  A run cancelled while its last step is a tolerant `map` (`onError: collect`) now stays cancelled; it used to end as a success.

### Patch Changes

- Updated dependencies [d5d564c]
- Updated dependencies [c87d68b]
  - @agentproto/workflow@0.9.0
  - @agentproto/tool@0.9.3
  - @agentproto/corpus@1.0.10
  - @agentproto/driver@0.6.1

## 0.24.0

### Minor Changes

- 957b861: A workflow can declare the card of an approval step in `metadata.agentproto.approvalCards.<step>` (the shape of a tool's `agentproto.approvalCard`, plus `args` for the values, written like `prompt`). `workflow-runtime` renders the values with the run's bindings and hands them to the host as `ApprovalStep.card` and `ApprovalRequest.card` (with `omitted` counting the values it did not hand over), and `CompileWorkflowOptions.onWarn` receives one line when a declaration names a step that is not an approval step. The daemon adds the declared lines to the request's card without replacing its own: every declared line carries the prefix "From the workflow: ", a value is printed as text and never interpreted, token-shaped text is hidden, nothing is cut or left out without saying so, a reference that does not resolve shows "value not available", and one keyed fingerprint of the whole card (values taken whole) is pinned in the request's payload. The fingerprint is an opaque, process-local value that ties the request to its card; nothing verifies it, and it cannot be checked again after a daemon restart. A workflow with no declaration opens the same request as before.
- 933276c: A workflow `approval` step opens a request in the approvals engine next to the parked run: the same answer can come from the request or from `workflow_escalation_resolve`, the first one wins, and a restart closes the request (`host-restart`). Two approval steps parked at once keep separate entries (answered by `approvalId`), and `ApprovalRequest` now names the workflow that contains the step, so a sub-workflow step is no longer attributed to its parent.

  Breaking type change: `workflowId` is now a required field of `ApprovalRequest` (`@agentproto/workflow-runtime`): code that builds an `ApprovalRequest` by hand must set it. Code that only receives one is unaffected.

### Patch Changes

- 19245c8: Workflow templates are rendered in a single pass: a value inserted into a prompt is no longer re-expanded as template text.

  Sections of the same name now nest by balancing their open and close tags. As a side effect, a false outer section drops its whole block, where it used to leave the text after the inner close and a stray `{{/name}}`.

- 0de520a: Workflow input and JSON Schema validation now compiles each distinct schema once. The shared Ajv instance was keyed on the schema object, and Ajv keeps every schema it compiles. Each `validateWorkflowInput` call (which normalizes `inputs` into a new object) and each re-read WORKFLOW.md compiled again and grew the instance for good: about 3 500 compiled schemas an hour in a long-running daemon. Validators are now keyed on the schema's JSON text, and past `MAX_COMPILED_SCHEMAS` (512) distinct schemas the Ajv instance is replaced.
- Updated dependencies [b3dc64e]
  - @agentproto/driver@0.6.0

## 0.23.2

### Patch Changes

- Updated dependencies [0831b96]
- Updated dependencies [2175136]
  - @agentproto/driver@0.5.0
  - @agentproto/tool@0.9.2
  - @agentproto/workflow@0.8.5
  - @agentproto/corpus@1.0.9

## 0.23.1

### Patch Changes

- Updated dependencies [878e09b]
- Updated dependencies [a11aa6f]
- Updated dependencies [954ec48]
- Updated dependencies [9ee5ef9]
  - @agentproto/driver@0.4.9
  - @agentproto/workflow@0.8.4
  - @agentproto/corpus@1.0.8

## 0.23.0

### Minor Changes

- 4d6b4c5: Repo maintenance survives restarts, partial failures and stale clones.

  - `branch_gc` without `base` fetches the remote first, then compares against its default branch (`origin/HEAD`, else an existing `origin/main` or `origin/master`); a repo with none fails with a clear `no base` reason (`BranchGcBaseUnresolvedError`) instead of a raw `rev-parse` error.
  - `branch_gc` holds every `remote` ref (`stale-remote-refs`) when the base remote's fetch failed, or was skipped (new `fetch: false` / `--no-fetch`) and FETCH_HEAD records no fetch of that remote within `maxFetchAgeHours` (default 24, also `--max-fetch-age-hours`). The plan reports it in `remoteFreshness`, and apply re-checks it before any upstream delete.
  - The `maintain` workflow keeps going when the branch or checkpoint plan fails (e.g. a refused `ls-remote origin`): the worktree gc and the report still run, the dependent verify/apply calls are skipped, and the report opens with a "Partial failures" section (also the run output's `failures`).
  - Workflows can set `resumeOnRestart: true`; the runner retries a run of such a workflow that a daemon restart interrupted at the next boot (completed steps replay from the journal). `maintain` opts in.

### Patch Changes

- f60fb39: Remove stale `eslint-disable` comments. No linter is configured in this repo; behaviour is unchanged.
- d16db37: Type the step lists in `compileWorkflow` with the AIP-15 `Step` union instead of `any` casts. No behavior change.
- Updated dependencies [386d931]
- Updated dependencies [f60fb39]
  - @agentproto/workflow@0.8.3
  - @agentproto/corpus@1.0.7
  - @agentproto/driver@0.4.8
  - @agentproto/tool@0.9.1

## 0.22.0

### Minor Changes

- 7982001: Pass the app data dir to app services, sessions and workflow steps (AIP-53 data plan). Every child the daemon starts for an installed app now receives its RESOLVED data dir as AGENTPROTO_APP_DATA_DIR, the same path the app_data_* tools resolve against: service processes (keep-alive and on-demand, stamped beside the identity vars so the ambient env can never shadow it), app_run sessions (env plus a descriptor meta key so restarts and continue-fresh re-assert it), an app-owned workflow's agent-step sessions, and its tool steps, which dispatch with the dir as the driver's hostEnv (a CLI driver delivers it when its sandbox.env.pass declares the name).
- b527dc7: Resume suspend steps on matching resume.on events and honour timeout_ms

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [6bdfb6f]
- Updated dependencies [0223ee2]
  - @agentproto/tool@0.9.0
  - @agentproto/corpus@1.0.6
  - @agentproto/driver@0.4.7
  - @agentproto/workflow@0.8.2

## 0.21.6

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [6693b03]
- Updated dependencies [d4fc593]
  - @agentproto/corpus@1.0.5
  - @agentproto/driver@0.4.6
  - @agentproto/tool@0.8.2
  - @agentproto/workflow@0.8.1

## 0.21.5

### Patch Changes

- @agentproto/driver@0.4.5
- @agentproto/tool@0.8.1
- @agentproto/corpus@1.0.4

## 0.21.4

### Patch Changes

- Updated dependencies [da79225]
  - @agentproto/tool@0.8.0
  - @agentproto/corpus@1.0.3
  - @agentproto/driver@0.4.4

## 0.21.3

### Patch Changes

- Updated dependencies [48a0e38]
  - @agentproto/tool@0.7.0
  - @agentproto/driver@0.4.3

## 0.21.2

### Patch Changes

- Updated dependencies [5b792bc]
  - @agentproto/corpus@1.0.2
  - @agentproto/driver@0.4.2
  - @agentproto/tool@0.6.1
  - @agentproto/workflow@0.8.0

## 0.21.1

### Patch Changes

- 57396eb: A workflow agent step parked on an approval now fails instead of reporting `done`: a step with no `policy` defaults to `{ awaiting: "fail" }` at run time, and `onAwaitingInput` fails on a pending permission request or on the mastra-agent "run suspended" note. The mastra-agent adapter runs an AGENT.md with `autonomy: 10` as one mode with no plan gate and no tool approvals (it keeps the daemon and MCP toolsets), so an unattended step such as scout-run can run. A workflow's declared input `default`s are now applied when a run (`workflow_run_file`) leaves them out, so `{{input.x}}` in a prompt no longer stays a literal placeholder.
- Updated dependencies [a0ecdcb]
  - @agentproto/driver@0.4.2
  - @agentproto/corpus@1.0.1

## 0.21.0

### Minor Changes

- 0380c2b: Agent workflow steps accept `placement` (an ordered sandbox ladder) and `turnRetry` (usage-limit and rate-limit fallback) selectors, and export the `AgentPlacementRef` and `AgentTurnRetryRef` types. The runtime session host forwards both onto the spawn, and a failed sandbox boot now settles its dedupe claim, so a labelled spawn walking a placement ladder moves on to the next rung instead of waiting on its own failed first attempt. The CI review-lane skill doc now describes the placement ladder and the turn-retry fallback.

## 0.20.3

### Patch Changes

- Updated dependencies [b67f58e]
- Updated dependencies [e301b84]
- Updated dependencies [e301b84]
  - @agentproto/corpus@1.0.0
  - @agentproto/driver@0.4.1
  - @agentproto/tool@0.6.1

## 0.20.2

### Patch Changes

- Updated dependencies [8aa0aeb]
- Updated dependencies [d3dd524]
- Updated dependencies [5ab8114]
- Updated dependencies [5ab8114]
  - @agentproto/corpus@0.9.0
  - @agentproto/driver@0.4.0
  - @agentproto/tool@0.6.0
  - @agentproto/workflow@0.8.0

## 0.20.1

### Patch Changes

- @agentproto/corpus@0.8.4

## 0.20.0

### Minor Changes

- 8b228b0: Add `AgentStep.access` / `AgentStep.route` and forward model-role auth `profile` and `route` to the maintain workflow's reviewer spawns. Add the opt-in `maintain --apply-reviewed` input, which reclaims agreed `review`-class branches subject to `branch_gc`'s line-coverage guard and reports guard refusals in the run report.
- 8b228b0: Pass a model role's auth `profile` and `route` to the maintain workflow's reviewer agent steps, and add the opt-in `applyReviewed` input that reclaims agreed reviewed branches under branch_gc's line-coverage guard.

## 0.19.1

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/corpus@0.8.3
  - @agentproto/driver@0.3.3
  - @agentproto/tool@0.5.2
  - @agentproto/workflow@0.7.2

## 0.19.0

### Minor Changes

- c1e3dfd: Harness-neutral system-prompt channel for AIP-42 AGENT.md projection. An adapter whose manifest declares `systemPrompt` now receives the projected AGENT.md text through that channel instead of as a first-prompt prefix, and no `session:harness-warning` is raised for it. Three `via` channels: `acp-meta` (claude-code — ACP `_meta.systemPrompt.append` on `session/new` and `session/load`), `inline-config` (opencode `instructions` file path and codex `developer_instructions`, layered into the CLI's inline JSON config env var) and `argv` (pi's `--append-system-prompt`, on every spawn including resume). Every other adapter keeps today's prefix + warning behaviour, and a sandbox spawn still warns — the box owns its own adapter configuration.

## 0.18.0

### Minor Changes

- fe3c879: An AIP-42 AGENT.md now reaches every harness, not just mastra-agent. `app_run` and workflow agent refs share one projection (`projectAgentToSpawn`): body, persona, boundaries and traits become the first prompt's prefix, declared tools scope a daemon gateway mount (`allowTools`) for any adapter, declared skills reach the spawn's `skills`, and each gap the harness can't honour raises a `session:harness-warning`. `composeInstructions` moves to `@agentproto/agent`. `app_run` spawns now get the daemon `/mcp` URL, workflow host spawns deliver session skills, and the AGENT.md path goes only to adapters whose manifest declares `metadata.agentManifestOption` (mastra-agent), so antigravity's `agent` option (an `agy` agent name) is no longer handed a path.
- ff572e6: Model role presets: switch the repo-maintenance reviewers between five named model sets with one key.

  - `@agentproto/runtime`: `MODEL_ROLE_PRESETS` (`opus`, `sonnet`, `haiku`, `go-free`, `free-sonnet`) and a new `modelRolePreset` config key (hot), a layer between the daemon's `models` and the built-in defaults. `model_roles` takes a per-call `preset`, reports the preset in effect and each role's required `adapter` (`opencode/…`/`opencode-go/…` → `opencode`, `claude-*` → `claude-code`, via `adapterForModelId`).
  - `@agentproto/workflow-runtime`: an `entry.mjs` agent step may pass `adapter` as a run-time selector; a selector that returns undefined keeps the agent ref's adapter.
  - `@agentproto/apps`: the `maintain` workflow takes `reviewPreset` and spawns each reviewer on the adapter its model needs, so an OpenCode Go free model runs on opencode instead of claude-code.
  - `@agentproto/cli`: `agentproto maintain --review-preset <name>`.

## 0.17.2

### Patch Changes

- dcf3f33: `run.retry` seeds the retry's workspace with a copy of the original run's `scratch/` and `artifacts/`, so replayed steps' files (and any supervisor fix) are present. Journal output relocation no longer overwrites files already in the destination.

## 0.17.1

### Patch Changes

- Updated dependencies [ab367ec]
  - @agentproto/tool@0.5.1
  - @agentproto/driver@0.3.2

## 0.17.0

### Minor Changes

- 4a833e9: Agent steps retry transport failures. A `kind: agent` step whose session dies before its first turn ends (killed or crashed mid-turn, "ACP connection closed") is re-spawned with the same prompt in the same run workspace, instead of failing the run. By default that is one retry after 1 s. A step can set `retry: { max_attempts, backoff, initial_ms }` in WORKFLOW.md, the same block gates take; `max_attempts: 1` turns it off, and a declared `retry` also covers spawn failures. A turn that ended is never retried (empty or errored reply, schema mismatch, input request), and neither is a deliberately ended session, a cancelled run or a `sessionRef` reuse. Each retry is logged as a `step.retrying` run event. New exports: `AgentSessionLostError`, `isAgentTransportFailure`, `DEFAULT_AGENT_TRANSPORT_RETRY`, and the `onAgentRetry` run hook.

### Patch Changes

- 3e61035: Release agent-step sessions as soon as their top-level step finishes when no step in the workflow reuses a session (`sessionRef`). Previously every finished step's session stayed live until the run ended, so a run parked on an approval (or a long one) accumulated idle sessions. `compileWorkflow` now sets `RuntimeWorkflow.reusesSessions: false` for such workflows; hand-built workflows keep the old release-at-run-end behavior.
- Updated dependencies [5b021a8]
  - @agentproto/tool@0.5.0
  - @agentproto/driver@0.3.1

## 0.16.0

### Minor Changes

- a68d1d6: Publish the browser stack packages that consumer apps depend on. Camofox, Chrome and Chromium browser providers, the browser session/profile model, the BrowserDriver, and the embedded pairing-host library are now published to npm under their existing public versions; adapter-browser, browser-process, driver, secrets and workflow-runtime carry forward their current versions so dependent bumps resolve.

### Patch Changes

- Updated dependencies [a68d1d6]
- Updated dependencies [4243c75]
  - @agentproto/driver@0.3.0
  - @agentproto/tool@0.4.0

## 0.15.0

### Minor Changes

- 036c9df: Fix a `kind: cli` tool step (and `kind: gate` step) hanging forever when the
  subprocess leaves an orphaned grandchild holding its stdout/stderr pipe open
  (e.g. a headless-Chrome renderer helper reparented to pid 1) — completion now
  settles on the direct child's own `exit` instead of waiting on the stdio
  `close` event, with a short drain window only as a ceiling. Both subprocess
  runners spawn detached and kill the whole process group on abort/timeout, so
  an orphan doesn't survive a cancel either. `tool` and `gate` steps also gain
  their own `timeout_ms` (new exported `DEFAULT_STEP_TIMEOUT_MS`, new
  `ToolStep.timeoutMs` field), defaulting to 10 minutes when unset.

### Patch Changes

- Updated dependencies [aa5e4bd]
- Updated dependencies [e8fc640]
  - @agentproto/corpus@0.8.2
  - @agentproto/driver@0.2.5
  - @agentproto/tool@0.3.2
  - @agentproto/workflow@0.7.1

## 0.14.0

### Minor Changes

- 8518b3f: Fix workflow_cancel: every step (agent, gate, map/pipeline fan-out) now refuses to dispatch once a run is cancelled, including a sibling in the same stage — not just a later one. A gate step's subprocess is killed via the abort signal instead of running to completion unsupervised.

## 0.13.1

### Patch Changes

- b0eeee7: Fix a regression where AIP-58 P4's per-run workspace broke cacheable `tool`/`agent` step replay: the resolved-input hash now ignores the run's own workspace path (a fresh absolute directory every run), and a cache hit relocates any workspace-relative file the entry recorded into the current run's own workspace.
- 8a29038: Add AIP-58 §6 run.retry (workflow_retry) — journal-sourced replay, no re-execution
- b9f9bb6: Fix `kind:"artifact"` steps and `outputsFiles` storing a run artifact as `artifacts/<key>` with no extension. The on-disk name is now the declared file's own basename (`outputsFiles.pdf: {path: transcript.pdf}` now lands at `artifacts/transcript.pdf`), with a colliding basename between two keys deterministically disambiguated by prefixing the second with its own key instead of silently overwriting the first.

## 0.13.0

### Minor Changes

- c3314bd: AIP-58 conformance harness (V1 green, V2-V8 tracked as `it.todo`) plus workflow input validation: a `WORKFLOW.md`'s shorthand `inputs` map now normalizes to JSON Schema, and a run with missing/invalid required input is rejected as `error.code = "invalid-input"` before any step runs.
- 7c059bc: AIP-58 §3 Outcome rule (P2): an agent step's session can now call the `run_request_input` MCP tool to explicitly suspend the step as `input-required` — the turn simply ending, or its final message reading like a question, never suspends it. A declared-but-unsatisfied `outputSchema` now fails as `error.code = "missing-output"` (replacing a bare thrown error) with a `hint: "possible-input-request"` triage aid when the final message looked like a question; a step declaring no contract at all still succeeds unconditionally, with one load-time warning per step. Suspended workflow runs resume via the existing `workflow_escalation_resolve { runId, payload }`, validated against the suspend's own JSON Schema before the transition.
- 579227e: AIP-58 §5/§9: per-run append-only event logs (`run_events` MCP tool with `sinceSeq` paging), real step visibility in `workflow_status` (tool/gate/map-item steps, compact by default with `full: true`), and indexed `<id>[<index>]` map/pipeline step hooks.
- 6c68009: Cache tool steps, key map items by index, surface cache hits as steps
- 9a5d311: Fix branch arms to be exclusive with an explicit join (F22); untaken arms surface as step.skipped
- bdb5830: repo-maintenance: missing-verdict retry ladder (same-session nudge + large-model retry) via the new read-only `branch_gc_verdict_get` tool (`BranchGcVerdictReader` port); fixed the maintain report's worktree classification counts; `tool_search` option for the claude-code adapter, auto-disabled for allowlisted agent steps; `{{index}}` support in agent-step `sessionRef` for fan-out session reuse; step session descriptors now echo the pinned model/effort.
- 219e8cf: Additive engine features for tolerant fan-outs and cleanup: a spawn circuit breaker for `map`/`pipeline` with `onError: "collect"` (`maxConsecutiveSpawnFailures`, `AgentSpawnError`, `skipped` outcomes, `onStepFailed` hook), workflow-level `finally` cleanup steps, per-step agent `cwd` resolution against the run cwd, the `branch_gc_review_worktree` tool (disposable detached review worktrees), and parallelized/memoized `merge-base` sweeps in branch gc. The maintain workflow caps reviews per run (`maxReviews`, default 40) and runs every reviewer in its own detached worktree.
- 502f4c9: Add AIP-58 §4 per-run workspace + artifacts (kind:"artifact", outputsFiles.required, run.publish/readArtifact)

### Patch Changes

- 582b79c: App workflow agent steps get three defaults they were missing (F25-F27 from the agent-apps-dogfood friction log). `workflow_run_file`/`startFromFile` without an explicit `cwd` now defaults agent-step (and run-level) spawns to the owning app's root, falling back to the daemon's active workspace — never a bare `/` — and records the resolved cwd on the run. `resolveAgentRefsForWorkflow` now honours, in order, a step's own `adapter:`, the AGENT.md's `metadata.adapter`/`metadata.harness` override, a model-based default (`claude-*` models run on `claude-code`), then the old blanket `mastra-agent` default, and forwards the AGENT.md's `model` to the spawn when the step sets none; a step-level adapter override no longer leaks `options` shaped for a different adapter. A declared `outputSchema` is now announced on an agent step's FIRST prompt (compact JSON Schema, or a short field list when unconvertible), not only on a rejected-reply retry.
- 1e871ec: Update the AIP-58 conformance harness to point V4/V6 at the host-layer tests (test-only; no export change).
- 5a466d6: Mount daemon /mcp gateway on workflow agent steps; fix prompt sections, map scheduling, run output persistence, maintain --wait
- Updated dependencies [cd00daa]
- Updated dependencies [6c68009]
- Updated dependencies [9a5d311]
- Updated dependencies [502f4c9]
  - @agentproto/driver@0.2.4
  - @agentproto/workflow@0.7.0
  - @agentproto/corpus@0.8.1

## 0.12.0

### Minor Changes

- 854db1f: Add mustache-style {{...}} interpolation and #/^ sections to agent/approval prompts

### Patch Changes

- 41b8b76: Fix explicit step.adapter/options to win over agent-ref resolution

## 0.11.1

### Patch Changes

- c27f0b8: Weekly minor/patch dependency bumps across workspaces (zod, @mastra/*, react, yaml, claude-agent-sdk, etc.).
- Updated dependencies [c27f0b8]
- Updated dependencies [f94b632]
  - @agentproto/corpus@0.8.0
  - @agentproto/driver@0.2.3
  - @agentproto/tool@0.3.1
  - @agentproto/workflow@0.6.1

## 0.11.0

### Minor Changes

- c809f12: Add optional model field to kind:agent workflow steps (same semantics as agent_start.model)

### Patch Changes

- Updated dependencies [c809f12]
  - @agentproto/workflow@0.6.0
  - @agentproto/corpus@0.7.3

## 0.10.1

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [66f73d9]
- Updated dependencies [2f37e7b]
- Updated dependencies [20ef731]
  - @agentproto/workflow@0.5.0
  - @agentproto/corpus@0.7.2
  - @agentproto/driver@0.2.2
  - @agentproto/tool@0.3.0

## 0.10.0

### Minor Changes

- f9e21fd: AIP-15 P2: `harness.knowledge[]` on `kind: "agent"` steps. A selector pins an AIP-10 corpus workspace (relative paths resolve against the WORKFLOW.md dir at load time; a missing workspace fails the load), `anyOf`/`allOf` tag filters, refined `kinds`, a `maxEntries` cap (default 50, slug-ascending deterministic order) and v1 `mode: "files"`. Before an agent step's spawn, the runtime resolves each selector with the corpus `resolveKnowledge`, writes the matched raw entries to `<stepCwd>/.knowledge/<workspaceBasename>/<slug>.md` plus a deterministic `INDEX.md`, prepends a prompt note pointing at the index, and records `knowledgeApplied: { workspace, matched, written }[]` on the step's run record. An empty match is not an error — it is recorded and emitted as a `session:harness-warning` (`knowledge-empty`). `resolveKnowledge`'s signature is unchanged; the new `filterEntriesByAllOf` helper beside it provides the AND-semantics post-filter.
- a48dc03: Implement AIP-15 P2 (harness pinning) and P3 (declarative gate steps).

  **P2 Changes:**
  - Add `AgentHarness` interface for spawn-time control (model, effort, role, tools, skills, cwd, promptFile)
  - Thread harness fields through agent session spawn paths (host and sandbox)
  - Emit `session:harness-warning` events when unsupported harness fields (tools, role) are encountered
  - Load `harness.promptFile` at workflow-load time and record sha256 for audit

  **P3 Changes:**
  - Add `GateStep` interface for shell-command checks (command, args, cwd, report, retry, on_fail)
  - Implement gate step execution with exit-code semantics, report parsing (JSON from stdout or file), and retry logic
  - Add exponential/fixed backoff retry strategy with reprompt-and-retry linking to prior agent steps
  - Emit `workflow:gate-report` events on every command attempt (not just final outcome)

  All changes maintain backward compatibility (optional fields, new types only, no removals).

- 1cd0220: Extract shared AIP-16 ref-prefix resolution logic into a new `resolveRefPrefixed` function that resolves the leading ref token of a string and returns the resolved value plus the literal remainder. Refactor `knowledge.ts` to use this new function, reducing duplication and enabling broader reuse of prefix-style ref parsing.

### Patch Changes

- c4bff00: Gate steps: resolve run-time refs in `cwd` and inside `args` strings. A gate's `cwd` and each `args[]` element now accept a LEADING `$input|$item|$steps.<id>|$index` ref token (AIP-16 prefix grammar) plus trailing literal text — e.g. `cwd: $input.bookDir`, `args: ["$input.bookDir/knowledge"]` — instead of only a bare whole-string ref for args (`$$` still escapes a literal `$`; an unresolvable ref throws naming the step and field). The resolved `cwd` is made absolute: an absolute value stays as-is, a relative one (incl. `.`) resolves against the workflow run's own cwd instead of the daemon process cwd. The string-ref resolver is factored into one shared implementation (`ref-string.ts`) shared with `harness.knowledge[]` selector strings.
- c4ebbd3: Run-time refs in `harness.knowledge[]` (AIP-15): a selector's `workspace` or tag/kind strings may now carry AIP-16 `$…` references. The loader leaves such strings verbatim (no relative resolution, no existence check) and flags the selector `deferred` internally (authoring `deferred` is rejected); the runtime resolves every string field against the run bindings before materialization — only the leading ref token (up to the next `/`) is replaced, so `$input.bookDir/knowledge` becomes `<resolved bookDir>/knowledge` — a relative resolved workspace joins to the run cwd, an unresolvable ref throws naming the step and field, and a workspace still missing after resolution warns `knowledge-workspace-missing` instead of throwing. `knowledgeApplied` records carry the resolved workspace.
- ece3cae: Extract shared `$steps.<id>` reference validation logic into a reusable utility in @agentproto/workflow, eliminating duplication across workflow-loader and workflow-runtime.
- e7e9261: AIP-15 `subworkflow` steps: the loader now compiles a declarative `with:` block into the step's `inputs` projection (AIP-16 ref grammar — literals, `$input.*`, `$steps.<id>.*`, resolved against the parent's bindings), so the child receives the mapped object instead of the parent's raw input verbatim; steps without `with:` are unchanged. `with` and `inputs` on the same step is a load error, and a `with:` ref to an unknown step id is rejected at load time naming the step and key. The runtime compiler's subworkflow projection is now strict: a referenced field that does not exist throws at run time naming the subworkflow step and key instead of silently passing `undefined`. Spec: `with` semantics added to `stepSubworkflow` in `specs/resources/aip-15/draft/WORKFLOW.schema.json`.
- a04bd29: `runWorkflow`'s `approve` hook may now return a full decision `{approved, who, note?}` (a bare boolean still works), `ApprovalStep` gains `artifacts` and `timeoutMs` (timeout resolves as rejected with `who: "timeout"`), and the step output records who decided.
- fe9a374: Bridge workflow runs to the app state ledger: a run started on behalf of an installed app (workflow id owned by exactly one installed app, or explicit `appId`/`appRunId`) now appends `stage-started` / `gate-report` / `stage-done` / `blocked` events with `by: "runner"` to that app's `<dataDir>/state/events.jsonl`, so an app's stage board (`app_state_get`) is written by the runner instead of staying empty. Appends are serialized, best-effort, and never fail the run. An optional `item` on the run stamps every ledger event to one sub-key inside each stage.

  Also: `kind: "gate"` step args now resolve per-run — `$…` reference strings expand against the run bindings (`$$…` stays a literal `$`; a ref that resolves to nothing throws naming the step and the arg), so a manifest gate no longer receives literal `"$input.x"` strings as arguments.

- Updated dependencies [c4bff00]
- Updated dependencies [f9e21fd]
- Updated dependencies [c4ebbd3]
- Updated dependencies [a48dc03]
- Updated dependencies [ece3cae]
  - @agentproto/workflow@0.4.0
  - @agentproto/corpus@0.7.1
  - @agentproto/driver@0.2.1
  - @agentproto/tool@0.2.2

## 0.9.0

### Minor Changes

- 11b5564: Add forward-only branch step compilation and subworkflow input projection support to the workflow runtime compiler, plus validation of step references at compile time.

## 0.8.1

### Patch Changes

- f0c51a7: Weekly dependency bump: update 9 minor/patch dependencies to latest versions.
  - @anthropic-ai/claude-agent-sdk 0.3.241 → 0.3.251
  - @ast-grep/napi 0.45.2 → 0.45.3
  - @earendil-works/pi-tui 0.84.2 → 0.84.4
  - @tanstack/react-query 5.102.2 → 5.102.8
  - @testing-library/react 16.3.2 → 16.3.3
  - e2b 2.45.0 → 2.46.1
  - tsx 4.23.12 → 4.23.13
  - turbo 2.10.11 → 2.10.12
  - zod 4.4.3 → 4.5.4

  No code changes; pnpm-lock.yaml updated to reflect new dependency versions.

- Updated dependencies [f0c51a7]
  - @agentproto/driver@0.2.1
  - @agentproto/tool@0.2.2
  - @agentproto/workflow@0.3.1

## 0.8.0

### Minor Changes

- b1a8b7e: Add declarative `onError: "collect"` support to workflow map steps. The runtime previously supported per-item error collection via `MapStep.onError`, but the declarative manifest layer did not expose this field. This change:
  - Adds `onError?: "throw" | "collect"` to the `StepMap` interface in `@agentproto/workflow`
  - Updates the compiler to read and propagate `onError` from declarative steps to compiled runtime steps
  - Includes comprehensive test coverage for the collection behavior with mixed success/failure outcomes

### Patch Changes

- Updated dependencies [b1a8b7e]
  - @agentproto/workflow@0.3.0

## 0.7.0

### Minor Changes

- 087f0ea: Declarative agent steps for AIP-15 workflows (WP-B4): author `kind:"agent"` steps with `agent.ref` (app-scoped agent ids) that resolve at compile time to concrete adapters + spawn options. Includes app installation/lifecycle tools (`app_install`, `app_run`, `app_list`, `app_status`, `app_stop`) for managing installed-app state and running agents as live sessions. Tool-id validation now shifts from STEP-DISPATCH time to INSTALL time, listing all missing ids upfront instead of failing one-at-a-time.
- 5e75a57: Add progressive step status reporting to workflow execution via optional `onStepStart` and `onStepComplete` callbacks. Steps now transition through pending → running → done states during execution, rather than remaining pending until workflow completion. This enables real-time progress tracking for long-running workflows.
- 2962637: **Feature: Agent step output text threading in workflows**

  Agent steps can now automatically capture their text output and inject it into subsequent steps' prompts, enabling multi-step workflows to share context and analysis. The workflow runtime captures the final message from each agent step (when `readFinalMessage` is available) and threads it through the bindings, making it accessible to downstream steps via the AIP-16 Selector pattern. Previous step outputs are formatted as `[Output from step "id"]\ntext` and prepended to the base prompt, improving agent reasoning across sequential steps.

### Patch Changes

- Updated dependencies [087f0ea]
  - @agentproto/workflow@0.2.0

## 0.6.0

### Minor Changes

- 23fa73e: Wire daemon tool-step registry into compileWorkflow; dogfood worktree-gc→notify

### Patch Changes

- Updated dependencies [831d4f5]
- Updated dependencies [23fa73e]
  - @agentproto/driver@0.2.0
  - @agentproto/workflow@0.1.1

## 0.5.0

### Minor Changes

- 57d1499: Route sandboxed agent-step spawns through spawnAgentSession; e2b installPackages boot option

## 0.4.0

### Minor Changes

- e0fbccc: Add opt-in per-item error tolerance (onError: "collect") to map/pipeline steps

### Patch Changes

- 7b53b8c: Relicense all packages from MIT to Apache-2.0
- Updated dependencies [7b53b8c]
  - @agentproto/driver@0.1.3
  - @agentproto/tool@0.2.1
  - @agentproto/workflow@0.1.0

## 0.3.0

### Minor Changes

- 7aaf24a: Add AgentStep.cwd selector and new worktree provision/gate/cleanup tools

### Patch Changes

- f8ebe41: Pass agent steps through the compiler unchanged
- 2154ed5: Pass agent steps through the compiler unchanged

## 0.2.0

### Minor Changes

- caab49e: Add AgentStep kind and AgentSessionHost; wire WorkflowRunner onto the interpreter
- 3cfe18a: Add outputSchema/maxRetries to AgentStep with validate-and-retry loop
- 887ea34: Add run-level cost ceiling (maxTotalCostUsd) and AgentSessionHost.readCostUsd
- 987db7b: Add PipelineStep: no-barrier staged concurrency over N items through K stages
- 4b76485: Add opt-in journal cache for cacheable steps — replay unchanged outputs on re-invocation

### Patch Changes

- a5c4701: Add package README and CLI concepts/workflows docs page

## 0.1.2

### Patch Changes

- Updated dependencies [78ac79e]
- Updated dependencies [dc870cf]
- Updated dependencies [2186e9e]
  - @agentproto/tool@0.2.0
  - @agentproto/driver@0.1.2

## 0.1.1

### Patch Changes

- Updated dependencies [1fc1750]
- Updated dependencies [1fc1750]
  - @agentproto/driver@0.1.1
  - @agentproto/tool@0.1.1

## 0.1.0

### Patch Changes

- Updated dependencies [44192c9]
  - @agentproto/driver@0.1.0
  - @agentproto/tool@0.1.0
