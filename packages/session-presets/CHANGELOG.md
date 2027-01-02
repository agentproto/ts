# @agentproto/harness

## 0.7.6

### Patch Changes

- 19ff781: The daemon auth token of a new E2B box is now always a fresh random secret, independent of the box's traffic-access token. `network.allowPublicTraffic` is forwarded when a box is created (omitted keeps E2B's default). When a box's public traffic is closed, the `e2b-traffic-access-token` header is sent on the provider's own calls, on the runtime's box and served-app probes, and returned in `authHeaders` (also for a resumed box with no stored daemon token). Requests that carry these credentials no longer follow redirects. A box created earlier keeps working: its stored token is read back, verified and reused; if the daemon is restarted anyway and that token equals the traffic token, it is replaced by a fresh one, and a plain resume logs a notice without the value.

## 0.7.5

### Patch Changes

- 57ee077: `agent_set_model` now reaches sandboxed sessions: the host forwards a live model switch to the box daemon's own session (the same channel as `agent_interrupt`) instead of answering `not-supported`, so the next turn in a box runs the new model.

## 0.7.4

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- 9cba81e: A sandbox session restart opts its box agent_start out of implicit dedup-by-label, so the box no longer answers it with the earlier killed row (#3071).

## 0.7.3

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).

## 0.7.2

### Patch Changes

- 89258dd: Weekly dependency refresh (minor-patch).

  Held back: `@mastra/code-sdk` stays at 1.14.0 via a root `pnpm.overrides` entry.

  From 1.16.0, `@mastra/code-sdk` declares `@mastra/core` as a peer (`>=1.80.0`)
  instead of an exact dependency, so pnpm binds it to this workspace's deliberately
  pinned `@mastra/core@1.66.0` — a version whose "exports" map does not define the
  `./knowledge` subpath that code-sdk's dist imports, which makes importing
  `@agentproto/adapter-mastracode-inprocess` (and every CLI test that imports it)
  fail with `Package subpath './knowledge' is not defined by "exports"`. 1.14.0 is
  the resolution this lockfile already proved green, so the hold pins it exactly
  rather than float onto an untested 1.15.x. Lift the hold once the
  mastracode-inprocess adapter moves to a `@mastra/core` that exports
  `./knowledge` (>= 1.78.0).

## 0.7.1

### Patch Changes

- 66c9f6d: Spawn sandbox sessions without the initial prompt, then deliver it over the box's `agent_prompt`, so a cold box's adapter install and first session cannot hold the spawn request open. Keep a bounded `agent_start` request ceiling (5 min, below the outer spawn budget) and log box id, adapter and elapsed ms on boot and restart failures.
- 66c9f6d: runtime: spawn a box session without the initial prompt and deliver it with the box's own `agent_prompt` afterward, both on boot and restart, so a cold box that installs an adapter before answering does not time out the spawn dial. Log sandbox `agent_start` failures with box id, adapter and elapsed ms.

  session-presets: keep the `agent_start` request ceiling at 5 minutes, below the outer spawn budget, instead of raising it to the outer budget.

## 0.7.0

### Minor Changes

- 84ac51b: Move the typed session presets from `@agentproto/harness` to `@agentproto/session-presets`. This is step 1 of 2 for AIP-45: the presets moved to `@agentproto/session-presets`, and the name `@agentproto/harness` now carries the AIP-45 runner (see the aip-45 changeset). `@agentproto/worktree` now imports the new package. The sandbox providers only update a doc comment that names the package, so they take a patch bump to satisfy the changeset coverage gate.

## 0.6.0

### Minor Changes

- 629e42c: Present a gated sandbox daemon's auth on the runtime's own MCP connection.

  - `ConnectHarnessOptions`/`HarnessClient.connect` accept `headers`, passed to
    the Streamable HTTP transport's `requestInit`.
  - `connectDaemonAgentSessionHost` forwards them through.
  - `createSandboxAgentSessionHost` sends `BootedSandbox.authHeaders` (or
    `Authorization: Bearer <token>`) so providers whose daemon is gated at the
    box itself — InstaBox's per-box `--auth-token` behind a public, otherwise
    unauthenticated edge — authenticate instead of 401-ing and getting reaped.

- 3a50c3d: fix(runtime): sandbox proxy interrupt auth (401) + no-output-stall during tool calls

  Les interrupts vers une session sandbox (E2B) échouaient tous en HTTP 401 :
  le proxy frappait la route brute `POST /sessions/:id/interrupt` du daemon de
  la box, qui exige un Bearer par-boot que l'hôte ne détient jamais — alors
  que le prompt passe par le endpoint MCP, lui accessible. Correction :
  `HarnessClient.interrupt` (`agent_interrupt`) + un `interrupt` sur le host
  daemon ; le `cancel()` du proxy l'emprunte — le même canal MCP que le prompt
  authentifie déjà. Le watchdog de stall ne se déclenche plus pendant un tool
  call en cours (phase `tool-call:*` / tool call actif) : un long `pnpm
install` n'est plus traité comme un stall.

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.

## 0.5.2

### Patch Changes

- 58c4eed: Forward posture to the box's agent_start for sandbox spawns and restarts, surface the box's spawnEnforcedPostures, expose spawnEnforcedPostures on adapter listings, and label spawn-enforced postures "(enforced)" in the VS Code posture picker and Configuration Lab.
- 58c4eed: Carry posture through sandbox sessions and label spawn-enforced postures in
  pickers. A sandbox (box-proxied) spawn or restart now forwards `posture` to the
  box's own `agent_start`, so the box daemon applies it like a local spawn
  (native mode, isolated spawn config, or the advisory preamble). Before, the
  host dropped it outright. The box's `agent_start` response carries
  `spawnEnforcedPostures`, and the host proxy surfaces it, so a box session reports
  `spawn-config` instead of advisory. An older box that reports nothing stays
  advisory. `GET /adapters` entries carry `spawnEnforcedPostures` (claude-code,
  opencode). The VS Code posture picker and Configuration Lab label those postures
  "(enforced)", applied on restart, instead of "(advisory)".

## 0.5.1

### Patch Changes

- 189a0f8: A session restarted on its still-alive sandbox box now resumes the adapter's own conversation inside the box (`agent_start` gained an internal `resumeSessionId` resume target; a rejected id falls back to a fresh in-box spawn plus the transcript digest, as before).

## 0.5.0

### Minor Changes

- 2d4457e: Send a device spawn's first prompt inside agent_start, in one dial

  `StartAgentArgs.prompt` now accepts a content block / block array (not just a
  string), exposing the inner `agent_start` schema's existing verbatim-prompt
  capability to harness callers; the device-sandbox bridge uses it to carry the
  controller-composed prompt in the spawn dial.

## 0.4.8

### Patch Changes

- 399fd2a: Device spawn must name where to land: an `agent_start({ sandbox: "device:<fp>" })` with neither `cwd` nor `workspaceSlug` now fails 4xx with `device_spawn_requires_repo_identity` (issue #1647 field report — it used to silently land in the target daemon's active workspace, wrong files/wrong AGENTS.md). An explicit `workspaceSlug` on a device spawn is forwarded over the bridge (marked `deviceBridge: true`) so the TARGET daemon resolves it against its own registry: there it fails 4xx with `device_bridge_workspace_unknown` naming the slug and the target's known slugs instead of falling back to the active workspace. Local spawn semantics are unchanged. `adapter_not_found` for a route-like slug (e.g. `opencode-go`) is now actionable — it names the corrective `adapter`/`model`/`route` usage. `StartAgentArgs` gains the internal `deviceBridge` bridge marker.

## 0.4.7

### Patch Changes

- 88f2836: Weekly minor/patch dependency bumps across workspaces (@modelcontextprotocol/sdk 1.30.0 → 1.30.1, @anthropic-ai/claude-agent-sdk 0.3.282 → 0.3.283, turbo 2.10.12 → 2.11.5, @tauri-apps/* 2.12, @tanstack/react-query 5.104, e2b 2.51, @earendil-works/pi-tui 0.87, tsx 4.23.15, @types/vscode 1.138).

## 0.4.6

### Patch Changes

- c27f0b8: Weekly minor/patch dependency bumps across workspaces (zod, @mastra/*, react, yaml, claude-agent-sdk, etc.).

## 0.4.5

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)

## 0.4.4

### Patch Changes

- 2fc4c69: Sandboxed sessions now report their spend, and PR footers pick it up.
  - `HarnessClient.usage(sessionId)` (`session_usage`) and an optional `usage` on
    `DaemonAgentSessionHost`. The runtime's sandbox spawn wires it as the session's
    `readUsage` hook, so a box's cost/tokens/model reach the HOST descriptor at
    every turn-end — the proxy's text stream never carried them, which is why the
    CI review footer showed no amount and no model for e2b-sandboxed `claude-sdk`
    reviews.
  - `readUsage` may now return `model`; a descriptor spawned without one adopts it.
  - PR-body footer cost refresh: a PR opened through the daemon is stamped the
    instant `gh pr create` returns — mid-turn, before a claude-code/claude-sdk
    session has reported any cost. The provenance reconciler now re-renders each
    recorded PR's footer once the session knows its spend (`replaceProvenanceFooter`,
    `stampFooterOnPr({ refresh: true })`), exactly once per PR.

## 0.4.3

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

## 0.4.2

### Patch Changes

- 8a3d53d: Fix two critical bugs in `monitorSessionWait`:
  1. **Stale fast-path**: The synchronous already-in-target-state check for `turn-end` now requires `opts.since !== undefined` to fire. Without a cursor anchor, there is no way to distinguish "the turn this wait is waiting for already finished" from "some turn finished hours ago". Fresh `agentproto sessions wait` CLI processes (which have no persisted cursor) now correctly fall through to the real bus-subscribe long-poll instead of instantly succeeding against stale history.
  2. **Dropped empty/reason fields**: `SessionTurnEndEvent.empty` (zero assistant output, zero tool calls) and `.reason` (e.g. `"error"`) are now propagated through all three branches of the wait monitor (ring-replay, sync fast-path, bus long-poll) so callers can distinguish productive turns from silent no-ops (bad auth/model config) or adapter-reported errors. CLI exit code 4 is added for these cases.

  Includes a new `currentEventsCursor()` method to capture race-free cursors for prompt+wait patterns that cannot otherwise subscribe before a turn completes.

## 0.4.1

### Patch Changes

- c1399f3: Weekly dependency update: bump @modelcontextprotocol/sdk, @mastra/core and ecosystem packages, turbo, tsx, and React types to latest patch/minor versions within semver constraints.

## 0.4.0

### Minor Changes

- bd79483: forward routed auth and provider route to sandbox daemon

## 0.3.0

### Minor Changes

- 57d1499: Route sandboxed agent-step spawns through spawnAgentSession; e2b installPackages boot option

### Patch Changes

- 3d403d7: Fix e2b sandbox timeout issues and add poll resilience.

  Root cause: e2b's per-command timeout defaults to 60s (even for `background: true` commands), killing the daemon mid-turn; sandbox lifetime defaults to 5min, reaped during long turns. Native reviewer failed on every PR, triggering fallback double-reviews.

  Changes:
  - **harness**: Increase MCP request timeout to long-poll window + 60s grace (client was aborting at 60s while server held 49s windows, leaving ~11s headroom)
  - **runtime**: Add poll resilience — retries transient failures up to 6x; make output pulls best-effort (offset-diff safe)
  - **sandbox-e2b**: Set `timeoutMs: 0` on serve command (disables per-command timeout); default sandbox lifetime to 45min (overridable); re-arm timeout on reconnect
  - **ci**: Add postcheck gate (prevent duplicate reviews when native lane posts then errors post-post); add verify gate (confirm review row exists on GitHub API); integrate Langfuse tracing (soft-fail when creds absent)

## 0.2.1

### Patch Changes

- 7b53b8c: Relicense all packages from MIT to Apache-2.0

## 0.2.0

### Minor Changes

- e029a35: Wire agent_start.sandbox: boot box + proxy session via SandboxAgentSessionProxy

### Patch Changes

- 5988bf4: Fix waitForSettled to poll past daemon timeouts via timedOut flag

## 0.1.1

### Patch Changes

- 8d1191e: Rename all MCP tool verbs to family-first taxonomy (agent*\*, session*\_, terminal\__, command\*\*, file*_, directory\__, browser\*\*, policy*_, routine\_\_, tunnel\_\*), split agent tools into a dedicated `agent-tools.ts` module, and fix harness call-sites.

## 0.1.0

### Minor Changes

- 01040cf: Add @agentproto/harness — typed coder/researcher/supervisor session presets over MCP

### Patch Changes

- a076432: Fix ask() race window, wait_for_any 20-child cap, and isError check in #call
- 3af9021: fix(harness): send hermes model via /model turn instead of spawn args
- 5e908f8: add model/effort manifest options to hermes; fix researcher turn-end sequencing
