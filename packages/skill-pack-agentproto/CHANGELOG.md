# @agentproto/skill-pack-agentproto

## 0.14.1

### Patch Changes

- e67edc0: The Telegram recipes tell agents to wire a bot of their own under another alias, and to leave the bot that answers approvals to the owner.
- dc0878d: A `prompt-session` cron job now follows a named agent across sessions. A session id of a named agent (a root session with an operator label that has been relaunched, handed over or is permanent) is recorded as that agent's label on create and update, and the answer says which target was kept. Older jobs follow the declared successor of their session, then the only live session of the agent; two live holders fail the run instead of guessing. A job's owner is followed the same way. A failed `prompt-session` run is now told to the job's recipient, or marked `unaddressed` for the operator webhook.
- 840f116: Require operator proof or an already paired device to confirm a pending daemon pairing by default. The Config page shows how to confirm from the daemon's terminal or a paired device. If you wrote your own `defaults.identity.anonymousOperator.refuse` list, it replaces the default one: add `device_pairing` to it to get this check. A list that already names `host_exec_and_auth` or `unclassified` includes it on its own.
- 7d5eddd: Add owner-side voice provider setup. The voice registry reads a persistent local credential store with environment-variable transition fallback, the daemon exposes diagnostic voice provider status, and the CLI adds `agentproto voice setup`, `list`, `status`, and `prefs` for credential entry from stdin, file, or environment variable with bounded access verification. Failed rotations keep the existing valid profile, and secrets are never passed as command arguments or returned by tools.

## 0.14.0

### Minor Changes

- 747cf1a: New `mail` skill: the capability skill for a mailbox that this daemon does not serve itself. It starts from `capability_discover { query: "mail" }` instead of guessing a provider tool, reads the finding's `access` level and server state, spawns the session that carries the bundle, and drafts for a person to send. It also covers the case where nothing is connected: what to say, and the discovery → `mcp_import` → `bundle_create` with `provides` path that connects a provider and labels it so the next caller finds it.

### Patch Changes

- 257fec3: `approval_consume` and its HTTP counterpart return `approval_pending`,
  `approval_denied`, or `approval_cancelled` for pending, denied, or cancelled
  requests, respectively. Callers that previously handled these states through
  `approval_not_approved` must handle the new codes. Exhaustive TypeScript
  handlers for `ApprovalErrorCode` must cover all three new members.
  `approval_not_approved` still applies to an approved request whose answer was
  marked `not_applied` and to the sudo human-decision check.
- e27cbea: Register the `agentproto reach` CLI verb in the skill coverage manifest (as an exception pointing to `docs/cli/verbs/reach.md`), alongside the local REACH connect workflow and `agentproto reach connect|status|test`.
- 578aba9: Clearer tool guidance and fewer misleading error messages: `tool_help {name:"approval_decide_delegated"}` now returns a full doc for the delegate-profile tool; `task_update` documents its allowed status moves (including why direct `pending` → `done` is refused) in the schema, family doc and long doc, and the refusal explains how to go through `in_progress`/`task_claim`; `sentinel_watch`'s `types` schema and docs name the `session` provider's three event types and how unknown types are refused; `self_inspect`'s `agent_not_found` message lists the paths searched and the available agent ids; `manifest` resolve errors explain missing inline identity fields (`DoctypeSpec.identityField`, a static field or a branch-aware function — `name` for skill/role, `name`/`id` for the two collection branches, propagated by extensions) and unavailable `ref` resolution in user terms instead of `invalid id 'undefined'` / `no resolveRef provided in context`; the MCP Skills extension only announces the `skill-file` resource template when the caller has at least one servable skill (checked cheaply, never failing the MCP request), and `skill_get`'s unknown-skill error lists the visible imported skills (or says there are none) on every unknown-name path. The `agentproto` skill states the daemon's port is configurable (default 18790), says where to discover it, and points to installing the whole skill pack when sibling skills are missing.

## 0.13.2

### Patch Changes

- d900260: AIP-72 recall. A feedback item can carry `recall`: it is shown again, in a
  bounded block, at the moments it lists, and each hand-over is journalled in
  the store. New `memory_recall` tool; `memory_list` and `memory_read` take
  `stats: true`. An item with `recall` is committed, superseded or archived only
  by the operator calling directly. A native memory
  capture no longer proposes a change that would drop an item's `recall`.

## 0.13.1

### Patch Changes

- a30e9a0: A change to the approval rules can now be sent for confirmation from the approvals panel, and answered either on the phone (the owner's signed card, as before) or at the terminal with `agentproto approvals confirm <id>`. The panel's own host gets three exact POST calls (prepare a draft, send it, cancel what the same read grant sent) and a read of their state; none of them writes a rule. Sending opens one request of the kind a proposal opens, one from the panel at a time, with the notes the approval page shows first (what the real gate says before and after, and the effect of a first seal). The terminal answer is a channel of its own that only that kind of request carries and only a decision marked by the confirmation route can use: it needs the operator's own proof, no `Origin`, the hash the command displayed to approve, and a real keyboard. Every change that is sealed now keeps the block it replaces in a file of its own, and its audit line carries the difference and the request. A change that cannot keep that block is not made.

## 0.13.0

### Minor Changes

- 8b3b3f2: Follow-ups: a wait nobody answers goes back to its owner instead of being shown again. New optional `followups.represent.reengageAfter` (for example `"P2D"`): past that delay the daemon stops presenting the card and sends the owning agent one notice for all its silent waits, in active hours and within `maxPerDay`. Off by default.

  Also fixed: an agent can close (`withdrawn`, with a reason) a wait whose approval expired unanswered; a card snoozed past its expiry wakes its owner at the date the human chose; the commitment opened by a yes closes `kept` when the approval is consumed; due notices say how to close each entry.

### Patch Changes

- 965e370: Teach `ap-sentinel` how to keep a watch honest: `sentinel_watch` refuses a made-up `types` name (an older daemon stores it and the watch stays silent); the list of event types `local-gh` really sends (a push and a comment send none); who is watched automatically (the session that opened the PR and its direct parent); how to prove a watch is alive; and what to tell the person waiting. The `sentinel_watch` tool reference gains the same pitfalls, and `drive-agents` routes to the skill. The sentinels guide no longer says a failing check is reported when a watch is created, and says where an event goes when its target session is closed or crashed.
- 560d9fe: `agentproto approvals panel` opens the approvals panel in the browser with its "Rules" tab able to read the rules. It asks the daemon for a one-time code (valid 60 seconds, used once) with this machine's operator proof and puts it in the address's fragment, so a browser never sends it to a server; the page exchanges it for a token that reads the rules for 15 minutes, kept in the page's memory only. The address is shown only when the browser could not be opened, or with `--print`. The command is the operator's: it is refused inside an agent session.
- d22d127: Remove the Code Team and Content Team apps from `@agentproto/apps`. The `codeTeam` and `contentTeam` exports, the `@agentproto/apps/code-team` and `@agentproto/apps/content-team` subpaths and their agents and workflows are gone, and `agentproto-apps-sync` no longer emits them or lists them in the catalog. The package is still 0.x, where a minor carries breaking changes.

  Migration: stop importing them. If you still want either team, copy its agents and workflows from the last published version into your own app and declare it with `@agentproto/app`.

  `agentproto-apps-sync` only writes; it removes nothing. A machine that already ran it keeps the `code-team` and `content-team` folders and any installed copy until they are removed by hand (uninstall the apps and delete `<base-dir>/code-team` and `<base-dir>/content-team`). A fresh sync rewrites the catalog, so the two entries disappear from it; only the folders and the installation remain. The mastra-agent adapter test drops its Code Team case, and the `ap-apps` skill examples use a placeholder app id.

- 991a560: Follow-ups: the delay before an agent is told about its silent waits, and what the notice asks it to do, can be set per agent. New optional `followups.represent.reengageByAgent` (`{ "<agent label>": { after?, note? } }`, `after: false` turns it off for that agent) and `followups.represent.reengageNote`. Two rules stay in every notice: silence is not an agreement, and one message per subject with no second attempt.

  Also fixed for that notice: a wait whose agent cannot be started is flagged `orphaned`, a notice sent late says so, and its failed attempts no longer count against the notice of a later expiry.

- 3bf9f1e: List the `operator-credential` CLI verb in the agentproto skill pack's verb table as an operator-only exception.
- 1210407: `sentinel_list`, `GET /sentinels` and `agentproto sentinel list` take filters `sessionId`, `status` and `subject` (AND), leave expired records out unless asked for (`status` naming them, or `includeEnded`), return the newest 50 by default (`limit`, `0` = no cut) and say what they left out (`total`, `endedOmitted`, `truncated`). `feeds` is returned by `sentinel_list` only when no filter is given, or with `includeFeeds`. `agentproto sentinel list --json` still prints the bare array and writes what was left out to stderr.

  `sentinel_watch` (create and join, MCP and `POST /sentinels`) drops empty or blank names from `types` before anything is stored or checked, so `types: [""]` behaves like no types given instead of storing a watch that never matches.

- 12fb4a3: `sentinel_watch` (MCP and `POST /sentinels`) now refuses a `types` name no provider of the subject can send (`unknown_types`, nothing created, the message lists the real names), refuses a request where none of the types can arrive through the chosen provider (`types_never_sent`), and returns `emits` and `neverSent` on success. Providers declare what they send through the new optional `emittedTypes(subject)`. `agentproto sentinel watch` prints the `neverSent` list as a warning. local-gh's shared poller now also reports failed workflow runs outside a PR, so a repo watch can ask for `github.workflow_run.completed` (one extra `gh run list` per snapshot, only while a live repo-wide watch can receive it; a PR-only feed still costs one `gh` call per snapshot). A `github:` name without an event and action (`github.pull_request`, `github.foo`) is refused.
- d374c7d: The `ap-git-hygiene` skill and the review-lanes reference now follow a standing merge go-ahead when the repo's `AGENTS.md` records one: an agent merges a PR that passes every check listed there, instead of asking for a yes on each PR. Auto-merge stays off limits.

## 0.12.1

### Patch Changes

- 32f621b: `harness_capabilities` now takes the canonical `harness` argument (`adapter` stays as a deprecated alias and adds a warning; passing both with different values is an error). Unresolved-slug errors and hints say "harness" instead of "adapter"; the shared slug-hint helpers are renamed to `harness-slug-hint.ts` (`authProfileAsHarnessHint`, `gatewayAsHarnessHint`). The `adapter_not_found` error code is unchanged. The `ap-adapters` skill example uses `harness` for `harness_capabilities` so the skill doc-check passes.

## 0.12.0

### Minor Changes

- a234877: Add the `proactivity` conduct skill (keep promises, wait on events, close loops with proof, decide when to ask a human, find the next useful work) and the `ap-followups` primitive for the `followups` tool family.

### Patch Changes

- f8788c6: CI lane reference: the example config now shows `cliSource: "npm"` as the default and `workspace` as the opt-in for unpublished CLI fixes.

## 0.11.1

### Patch Changes

- a7dc9f5: The `local-gh` fallback provider polls one sentinel at most once a minute and waits 15 minutes after a GitHub rate limit instead of retrying within 30 s. `sentinel_poll_now` keeps that floor and says so. The agentproto skill now tells agents to wait for the PR, CI and review events the daemon already receives instead of looping on `gh run view` or `gh pr checks`.
- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.

## 0.11.0

### Minor Changes

- 08accf2: Document the approval tools (`approval_request`, `approval_get`, `approval_wait`,
  `approval_consume`, `approval_cancel`) as a tool family doc, and add the
  `ap-approvals` skill that teaches the ask, wait, consume flow.
- f793e8c: Add the `ap-desktop` skill covering the Claude Desktop and Codex Desktop
  conversation tools (`desktop_conversation_list` / `_read` / `_create` / `_ask`),
  and list it in the master map.
- 608044c: Document the branch-gc, worktree, maintain and pr tool families
  (`branch_gc*`, `worktree_status`, `worktree_gc*`, `maintain_run`, `pr_open`)
  and add the `ap-git-hygiene` skill: look before deleting, restore a branch,
  open a PR, and never merge.
- bb19e82: Add the `ap-memory` skill and the `memory` tool family doc covering the AIP-72
  memory tools (`memory_search`, `_list`, `_read`, `_write`, `_supersede`,
  `_archive`, `_dismiss`): propose versus commit, who may commit, and the
  revision rules.
- 7b1a81e: Document the sentinel tool family (`sentinel_watch`, `sentinel_list`,
  `sentinel_routes`, `sentinel_unwatch`, `sentinel_poll_now`,
  `list_sentinel_adapters`, `setup_sentinel_provider`) and add the `ap-sentinel`
  skill: watch a PR or a session, force a check, stop, and set up a provider.
- 3f9493d: add review tool family doc and the ap-review skill
- 70db063: `agentproto pack build` accepts `--manifest <path>` to build from a manifest other than `<dir>/manifest.json` (its `sourceDir` resolves against the manifest's own directory); without it nothing changes. `skill-pack-agentproto` now stages `dist/gen/` before the pack build: tool family markers in a skill are replaced by the generated tool reference, a generated `ap-tool-index` skill lists every family, and the master card's tool count and skills table are generated. `ap-desktop` takes its tool reference from the generated block.

### Patch Changes

- b61cd99: Document the account slots, account health and quota tool families and add the generated `ap-accounts` skill (read quota, find an exhausted account, swap or reorder slots, reopen an account).
- 1b325b8: Document the pairing, devices and join-token tool families and add the generated `ap-devices` skill (pair a client, register a host machine, join a remote machine by token).
- 45e5612: ap-import-mcp skill: document the optional `allowTools` import-level restriction (exact names or `*` patterns), how re-imports preserve an existing list, and that an empty list allows nothing.
- dbf7e6c: Remove `LEGACY_UNDOCUMENTED_TOOLS` from `@agentproto/runtime/tool-docs` and the "Not yet documented" section of the `ap-tool-index` skill: every daemon tool now has a family doc, and a test requires it.
- 6d95ca3: Internal: pure render functions (family block, reference page, tool index, skills table, derived manifest) with unit tests, and a development dependency on `@agentproto/runtime`. No change to the published skills.
- fcaf8b4: Fix the stale `ap-*` skills and the master card: every tool call is a
  `{"tool", "args"}` block that matches the real tool surface (`harness` instead
  of the deprecated `adapter`, real field names for the session, cron, policy,
  queue and conversation tools), the spawn card lists `presetId`, `workspaceSlug`,
  `skills`, `bundles` and `keepAlive`, code line-number references are gone, and
  the hand-written skill counts are removed from the manifest and README.
- 9556e7c: Fix the stale `pb-*` playbooks: tool calls are `{"tool", "args"}` blocks valid against the real tool surface, `harness` replaces `adapter` in spawn examples, and opaque fields are described in prose.
- 5866711: Validate skill examples with real zod schemas; export doc check helpers
- 841f13d: Document the `agent`, `messaging`, `tasks` and `policies` tool families
  (`agent_*`, `message_*`, `inbox_*`, `task_*`, `policy_*`): examples validated by
  the real schemas, return fields, pitfalls and the human gate on `policy_ack`.
  They feed `tool_help` and the `ap-tool-index` reference pages.
- 3875165: Document the `workflows`, `cron`, `routines`, `commands` and `terminals` tool
  families (`workflow_*`, `run_*`, `cron_*`, `routine_*`, `command_*`,
  `terminal_*`): examples validated by the real schemas, return fields, pitfalls
  and the human gate on a parked workflow approval. They feed `tool_help` and the
  `ap-tool-index` reference pages.

## 0.10.6

### Patch Changes

- 4b307d0: use neutral names in comments, docs, examples and tests

## 0.10.5

### Patch Changes

- d30d2b4: Agent merge rule: no merge on an agent's own initiative and no auto-merge, except an explicit operator request naming the PR (PR re-checked green/approved/CLEAN with every review observation addressed, squash only, no other PR touched).
- 5b792bc: Remove private product and repository names from comments, docs, examples and tests.

  `@agentproto/auth` no longer ships a vendor provider: the `acmeAuthProvider`-style builtin export is removed and `BUILTIN_AUTH_PROVIDERS` is empty, so the registry starts empty. A host declares its own provider with `parseAuthProviderManifest` (or `defineAuthProvider`) and `registerAuthProvider`, which already existed. Breaking for code that imported the old export or looked the old id up without registering it.

  `@agentproto/role-catalog`: the legacy role map export is now `LEGACY_OPERATOR_ROLE_MAP`.

  `@agentproto/apps` (session-steward): new `extraClosableOrigins` input appended to the closable origin list in force. The generic default roots are `orchestrator` and `orchestrator:*`; a host that stamps its own root label adds it with `extraClosableOrigins`.

  The private Replicate fine-tune entry is dropped from the model catalog.

## 0.10.4

### Patch Changes

- 9bcae2b: agentproto skill: add a "Rules and permissions" section (task board writes and status transitions, driving a session, message_parent, cold restart, host guard and idle reaper, keepAlive), each rule with its file:line and the conduct to hold.
- 44277f5: Docs: a cloud spawn's `model` does apply (through `ANTHROPIC_MODEL`), the account is always the daemon user's claude.ai login (`access`, slots and presets are skipped), and a `claude setup-token` credential cannot create cloud sessions.
- 02114df: A harness preset can omit `profileRef` and `defaultModel`. No `profileRef` means the harness bills on its own login (`claude-code-cloud`, or `claude-code`/`codex` logged in): a spawn through that default passes no `access`, exactly like an `agent_start` without `access`. No `defaultModel` means the vendor picks its own default (no model sent). An explicit `profileRef` keeps the existing exists/enabled/allowlist checks. `harness_preset_create`, `harness_preset_list`, default resolution at spawn, `agentproto preset resolve`, reviewer preset resolution `user_preset_resolve` and the config UI's display handle the absent fields (creating one from the config UI form is not supported yet).

## 0.10.3

### Patch Changes

- 718dff0: The idle reaper never stops a pinned session (pinned now means never stopped, it was only a sort flag), nor a session that holds an approval (one it requested that is pending, or approved and not yet consumed). When such a session still exits, its AIP-59 sub-session revoke, which closes the Bureau tabs it owns, is deferred until the approval is consumed, denied or expired, so an approved card no longer turns into FORM_LOST. The approval-to-session link is the existing `requestedBy.sessionId`; no store change.

## 0.10.2

### Patch Changes

- e429491: Document the `auto` reviewer sandbox (computer fleet first, capped e2b overflow, plain e2b fallback) in the CI review lanes reference.
- 68a84bc: Add per-rung agentStartTimeoutMs and box start diagnostics to placement
- 0380c2b: Agent workflow steps accept `placement` (an ordered sandbox ladder) and `turnRetry` (usage-limit and rate-limit fallback) selectors, and export the `AgentPlacementRef` and `AgentTurnRetryRef` types. The runtime session host forwards both onto the spawn, and a failed sandbox boot now settles its dedupe claim, so a labelled spawn walking a placement ladder moves on to the next rung instead of waiting on its own failed first attempt. The CI review-lane skill doc now describes the placement ladder and the turn-retry fallback.

## 0.10.1

### Patch Changes

- d9a8be3: Let a cron job declare `notify: "onFailure"` so a successful `kind: "command"` run reaches followers as an `fyi` inbox entry instead of waking them. A failing command still crashes and wakes. Exposed by `cron_create`, `cron_update`, `cron_list`, `POST /cron`, `PATCH /cron/:id`, and `agentproto cron add --notify`.
- 201b612: End a clerk reaction dead when its `run.command` exits non-zero or is terminated by a signal/timeout, instead of recording a dishonest done (runtime). Document the behavior in the shipped `ap-reactions` skill guide (skill pack).

## 0.10.0

### Minor Changes

- 6a4d5c2: Add the `ap-reactions` skill (AIP-71 event routines, AGENT.md `on` maps, builtin brain-ingest and clerk reactions, `GET /reactions`) and document `dedupeKey` in `ap-prompt-agent`, with corrected guidance on the `session:clerk-pass` scope and `on`-entry retry/cooldown behavior.
- 6a4d5c2: Add the `ap-reactions` skill (event routines, AGENT.md `on` maps, `session:archive`, the opt-in brain-ingest and clerk reactions, `GET /reactions`) and document `dedupeKey` in `ap-prompt-agent`.

### Patch Changes

- 97a0074: Rename three packages to their AIP-70 names: `@agentproto/llm-endpoint` to `@agentproto/inference-endpoint` (AIP-61), `@agentproto/app-kit` to `@agentproto/app` (AIP-53) and `@agentproto/mastra` to `@agentproto/bridge` (AIP-52). The old names stay as deprecated re-export shims with the same exports, and every workspace dependency, import, test and doc points at the new names.
- 97a0074: Complete the AIP-52/AIP-53/AIP-61 batch renames: add the canonical `@agentproto/bridge`, `@agentproto/app` and `@agentproto/inference-endpoint` packages (moved from `mastra`, `app-kit` and `llm-endpoint`), keep the old names as deprecated re-export shims, and repoint every workspace dependency, import, test and doc at the new names.

  This complements the changeset already in the PR (`.changeset/aip70-p3-batch7b-renames.md`); the two are merged by changesets so each package is bumped at most once.

## 0.9.0

### Minor Changes

- c9553f7: Let a `prompt-session` cron job target an AGENT LABEL instead of a session id: `action.agent` (or the `agent:<label>` spelling in `sessionId`, from `cron_create` or `agentproto cron add --target-session agent:<label>`). The label is resolved when the job FIRES, not when it is created, so the job survives the target agent being relaunched under a new id (a restart or continue-fresh keeps the label, the id changes). Resolution picks the newest live session with that label (exact, case-insensitive), follows a retired session's successor chain, revives an ended session through the usual restart path, and otherwise fails the tick naming the label; the run result records the session id the label resolved to. Jobs that carry a plain `sessionId` keep working unchanged.

## 0.8.10

### Patch Changes

- d7f5063: Replace the stale `pb-build-app` skill with the rewritten `agentproto-apps` authoring skill (updating the manifest, README, and every cross-reference), and fix the book/react-ts/vanilla scaffold templates' invalid `cost_class: cheap` to the accepted `trivial`.
- d7f5063: Replace the stale `pb-build-app` skill with the rewritten `agentproto-apps` authoring skill, and fix the scaffold templates' invalid `cost_class: cheap` to `trivial`.

## 0.8.9

### Patch Changes

- 42dfcb1: Added `session_role_refresh` and `session_role_watch` MCP tools (AIP-42 hot role refresh): a manifest-spawned session's AGENT.md can now be re-read and applied to a live keepAlive session without a restart. A changed role (body/persona/boundaries/traits text) is pushed into the session as a steer notice telling it to adopt the new text without replying to the user; a changed `tools` list is only reported (`toolsChanged: true`), since stdio MCP servers are fixed at spawn and need an actual `session_restart` to change. `session_role_watch` is the opt-in, event-driven (fs.watch, debounced, never polling) companion that calls the refresh automatically on every AGENT.md edit — off by default. This generalizes the ad-hoc composed-prompt-hash mechanism apps like Orchestrator previously hand-rolled for their own personas. The `ap-lifecycle` skill doc now documents both tools.
- 42dfcb1: AIP-42 hot role refresh: new `session_role_refresh` and `session_role_watch` MCP tools re-read a manifest-spawned session's `AGENT.md` and apply the parts that can change in place without a restart. A changed role (body/persona/boundaries/traits text) is steered into the live session as a notice telling it to adopt the new text without replying to the user; a changed `tools` list is only reported (`toolsChanged: true`), since stdio MCP servers are fixed at spawn and need an actual `session_restart`. `session_role_watch` is the opt-in, event-driven (fs.watch, debounced) companion that refreshes automatically on each AGENT.md edit — off by default and in-memory only. The `ap-lifecycle` skill doc documents both tools.

## 0.8.8

### Patch Changes

- 68c5ce6: Document ui.renders and terminal session list pagination.
- ab367ec: Narrow `session_list` server-side instead of reading hundreds of sessions. New optional filters, shared by the MCP tool, `GET /sessions` and `agentproto sessions [list]`: `q` (substring over id/name/label/title/cwd), `excludeNoise` (drops `review:*`/`wf:*` sessions and ended command / plain-terminal runs), `excludeLabelPrefix`, `excludeLabels`, `excludeKinds`, `rootOnly`, `parentSessionId`, `updatedSince` and `startedSince` (ISO or relative, e.g. `24h`). Rows now come back newest-activity first and the response carries `total` for the filtered set. `fields` is now honoured without `limit`, and `session_list` errors are returned as tool errors. Without any filter the response only gains `total`. `paginated` in `@agentproto/tool` gains an `includeTotal` option; the long-form help moves to `tool_help {name:"session_list"}`.

## 0.8.7

### Patch Changes

- 4a833e9: Agent steps retry transport failures. A `kind: agent` step whose session dies before its first turn ends (killed or crashed mid-turn, "ACP connection closed") is re-spawned with the same prompt in the same run workspace, instead of failing the run. By default that is one retry after 1 s. A step can set `retry: { max_attempts, backoff, initial_ms }` in WORKFLOW.md, the same block gates take; `max_attempts: 1` turns it off, and a declared `retry` also covers spawn failures. A turn that ended is never retried (empty or errored reply, schema mismatch, input request), and neither is a deliberately ended session, a cancelled run or a `sessionRef` reuse. Each retry is logged as a `step.retrying` run event. New exports: `AgentSessionLostError`, `isAgentTransportFailure`, `DEFAULT_AGENT_TRANSPORT_RETRY`, and the `onAgentRetry` run hook.
- dbf571c: Documentation updates: tunnel privacy/revoke docs, OpenRouter pricing tiers, and knowledge provider supersede/explain.
- e927cb2: Docs: document tunnel private-by-default and revoke, knowledge supersede/explain, pricing tiers, and compaction checkpoint/compactRequiresOperator.

## 0.8.6

### Patch Changes

- 461df5e: Package-metadata refresh accompanying the vendored-specs resync (PR #1554): homepage URLs and keyword tags renumbered to the ratified AIP numbers (app-kit/apps → AIP-53, mastra → AIP-52, define-doctype → AIP-56, wallet → AIP-49), a stale agentik.net homepage corrected (redaction), new keyword tags (pair-client → AIP-59, runtime → AIP-46/AIP-58), and test/doc-comment updates replacing the retired sandbox AIP-61 placeholder with a 9999 fixture number (product, ref), plus bundled SKILL.md renumbering (skill-pack-agentproto) and a routine doc comment aligned with the now-upstream `targetAgent` variant. No runtime behavior changes.

## 0.8.5

### Patch Changes

- 8a29038: Add AIP-58 §6 run.retry (workflow_retry) — journal-sourced replay, no re-execution

## 0.8.4

### Patch Changes

- 4e398a9: Unify the display-mode toggle into `@agentproto/app-client/display-mode`: the panel bridge and the `window.McpApp` bridges now share one installer with host-aware placement (`safeAreaInsets`), theme support, an `optimistic` mode, and `mountToggle` for inline placement. Runtime exports `injectMcpAppBridge` / `MCP_APP_BRIDGE_SCRIPT`; the bridges expose `getHostContext` / `onHostContext` / `displayMode`.
- 6c68009: Cache tool steps, key map items by index, surface cache hits as steps
- db9b586: Docs: document inter-session messaging (`inbox_wait` supervision loop, `message_send`/`message_reply`/`inbox_*` tools, `messaging` config block) in `ap-prompt-agent` and `pb-supervise-parallel-mission` skills.
- 9a5d311: Fix branch arms to be exclusive with an explicit join (F22); untaken arms surface as step.skipped
- 502f4c9: Add AIP-58 §4 per-run workspace + artifacts (kind:"artifact", outputsFiles.required, run.publish/readArtifact)

## 0.8.3

### Patch Changes

- 39b0ac5: Queue agent_prompt/inbound routing by default instead of rejecting mid-turn

## 0.8.2

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)

## 0.8.1

### Patch Changes

- 8215419: Give installed apps a data directory distinct from their source directory. The `app_data_*` plane now anchors to `InstalledApp.dataDir` (default `<dir>/data`) rather than the app's `dir`. Custom data directories are set with `app_install {dataDir}` / `agentproto app install --data-dir`, or hinted by APP.md `data: { dir }`. Full backward compatibility: pre-dataDir files under `<appDir>` are still found via fallback; under the default layout the legacy `data/` spelling is collapsed so existing paths continue to work.

## 0.8.0

### Minor Changes

- 0259d5f: Rewrite the agentproto-plugin skill pack as a 3-layer family: an L0 master map (`agentproto`), 18 L1 primitives (`ap-*`) that each teach one daemon action, 4 L2 groupers that route to primitives without duplicating mechanics, and 6 L3 end-to-end playbooks (`pb-*`). Removes the old flat set (adapter-setup-kit, agent-session-orchestration-agentproto, durable-supervision, hermes-headless-background, light-coder-orchestration, nested-orchestration, supervisor-session). Keeps `agentproto-apps` (app-dir anatomy / `app serve` UI bridge / `app_data_migrate` / smoke-test recipe are not covered by the new primitives) and `agentproto-llm-endpoint` (its CLI `--base-url`/`--auth-token` guidance matches the current CLI; the rewrite's copy claims those flags don't exist). Ported from the already-reviewed rewrite in demo-app (demo-app#86).

## 0.6.1

### Patch Changes

- 99fb2fb: Accuracy pass on skill documentation and AGENTS.md. Fixes ~20 tool names in skill documentation to match current runtime API (agent*output, command_log_tail, file*\_, terminal\_\_, etc.). Corrects permissions_respond schema documentation. Removes diverged duplicate SKILL.md file from packages/cli/skill/ (never imported by code but shipped in npm tarball). Updates reference documentation paths and line numbers.
- b941fd1: Translate French skill documentation to English. Includes supervisor-session, durable-supervision, agent-session-orchestration-agentproto, nested-orchestration, light-coder-orchestration, hermes-headless-background, adapter-setup-kit, and bureau quickstart. Preserves all API names, commands, JSON, paths, and code examples verbatim. Also applies bundled API reference fixes: execute_command → command_execute, read_file/write_file → file_read/file_write, get_agent_session_output → agent_output, create_tunnel → tunnel_create.

## 0.6.0

### Minor Changes

- 5cfe945: Add agentproto-apps skill for building and operating AIP-42 agent apps

## 0.5.3

### Patch Changes

- ab0c2e5: Documentation: add Preflight section to supervisor-session skill (load target repo's agent-instructions, validate auth profile + adapter list before spawn); add Brief Contract section containing operational discipline block (gate = exit code not piped output, truth = disk not report, foreground waits, wedged-session recovery, auth-by-profile-method) meant to be copied verbatim into every executor/supervisor brief. Add cross-references to Brief Contract from nested-orchestration, light-coder-orchestration, agent-session-orchestration-agentproto, and durable-supervision skills.
- ff9c348: Fold RoutineRunner into AIP-15 workflow; routine\_\* verbs become deprecated workflowRunner aliases
- 1cbb910: Remove deprecated RoutineRunner aliases and workflow shim (Phase B3 cleanup).

  The imperative RoutineRunner engine was removed in Phase B2; this PR eliminates the 4 deprecated MCP verbs (`routine_start`, `routine_status`, `routine_cancel`, `routine_escalation_resolve`), their HTTP run routes, and the thin `routine-workflow-shim.ts` that backed them. Preserves AIP-41 routine tools (`routine_list`, `routine_trigger`, `routine_reconcile`) and the `GET /routines` registrar listing route.

## 0.5.2

### Patch Changes

- a97108b: Add CI review/fix lanes and skill-authoring reference guides to the agentproto skill

## 0.5.1

### Patch Changes

- a7599f4: Add inbound + edge/WAF access gates and fix /v1 pack-path normalization
- 98cb3a7: Document edge token layer, print-waf-rule, and public model discovery in the agentproto-llm-endpoint skill's SKILL.md
- 76a6537: Prescribe native agent_start({worktree}) over manual git worktree add in supervisor skills

## 0.5.0

### Minor Changes

- c271e80: Add skill-pack packages and extract shared zip helper with path fix
