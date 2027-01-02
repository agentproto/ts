# @agentproto/adapter-claude-code-cloud

## 0.3.28

### Patch Changes

- Updated dependencies [9dfc93a]
- Updated dependencies [81e4ee5]
- Updated dependencies [8370638]
- Updated dependencies [efe3afa]
- Updated dependencies [f4bac7b]
- Updated dependencies [acecea5]
- Updated dependencies [bc5b2d8]
- Updated dependencies [4f277bd]
- Updated dependencies [820f261]
- Updated dependencies [c96b589]
- Updated dependencies [4e6578a]
- Updated dependencies [e22e165]
  - @agentproto/harness@4.10.0
  - @agentproto/adapter-claude-sdk@0.7.58

## 0.3.27

### Patch Changes

- 0506588: Bump adapter npm pins to the latest minor/patch (smoke tested on the update PR).
- Updated dependencies [0506588]
- Updated dependencies [86a79f0]
- Updated dependencies [0299a1a]
  - @agentproto/adapter-claude-sdk@0.7.57
  - @agentproto/harness@4.9.0

## 0.3.26

### Patch Changes

- Updated dependencies [85b48b6]
- Updated dependencies [fae136d]
- Updated dependencies [d900260]
- Updated dependencies [632c447]
- Updated dependencies [16ee026]
  - @agentproto/harness@4.8.0
  - @agentproto/adapter-claude-sdk@0.7.56

## 0.3.25

### Patch Changes

- Updated dependencies [dba8709]
- Updated dependencies [3287630]
- Updated dependencies [e060aed]
- Updated dependencies [f21f816]
- Updated dependencies [e47c53b]
- Updated dependencies [cf7e855]
- Updated dependencies [df8cc7a]
  - @agentproto/harness@4.7.0
  - @agentproto/adapter-claude-sdk@0.7.55

## 0.3.24

### Patch Changes

- c3568c0: Bump adapter npm pins to the latest minor/patch (smoke tested on the update PR).
- Updated dependencies [01d9736]
- Updated dependencies [c3568c0]
- Updated dependencies [237326c]
- Updated dependencies [a86d48d]
- Updated dependencies [ee84c2d]
- Updated dependencies [1ad37c6]
- Updated dependencies [cb85f67]
- Updated dependencies [956923a]
- Updated dependencies [956923a]
- Updated dependencies [f6f924a]
- Updated dependencies [487d507]
- Updated dependencies [20706e9]
- Updated dependencies [76ee4ad]
- Updated dependencies [80acbf9]
- Updated dependencies [8c3fd6d]
- Updated dependencies [35fed47]
- Updated dependencies [0ed85a7]
- Updated dependencies [a5387e7]
- Updated dependencies [aacd032]
- Updated dependencies [e26a575]
  - @agentproto/adapter-claude-sdk@0.7.54
  - @agentproto/harness@4.6.0

## 0.3.23

### Patch Changes

- @agentproto/adapter-claude-sdk@0.7.53
- @agentproto/harness@4.5.6

## 0.3.22

### Patch Changes

- @agentproto/adapter-claude-sdk@0.7.52
- @agentproto/harness@4.5.5

## 0.3.21

### Patch Changes

- dceffd6: Migrate the adapter ACP servers to the SDK 2 app API while retaining ACP v1 on the wire.
- Updated dependencies [44f0b6c]
- Updated dependencies [dceffd6]
- Updated dependencies [9eca1a9]
- Updated dependencies [0a6d9f8]
- Updated dependencies [3de5698]
  - @agentproto/harness@4.5.4
  - @agentproto/adapter-claude-sdk@0.7.51

## 0.3.20

### Patch Changes

- Updated dependencies [5291832]
  - @agentproto/adapter-claude-sdk@0.7.50

## 0.3.19

### Patch Changes

- b6e4b06: Validate incoming cloud session event payloads with zod before mapping them to ACP updates, instead of casting them to the SDK message type. A malformed payload is now skipped rather than reaching the mapper.
- Updated dependencies [4200dbc]
- Updated dependencies [386d931]
  - @agentproto/harness@4.5.3
  - @agentproto/adapter-claude-sdk@0.7.49

## 0.3.18

### Patch Changes

- @agentproto/adapter-claude-sdk@0.7.48

## 0.3.17

### Patch Changes

- Updated dependencies [8cb97cc]
- Updated dependencies [6feca8c]
  - @agentproto/adapter-claude-sdk@0.7.47
  - @agentproto/harness@4.5.2

## 0.3.16

### Patch Changes

- @agentproto/adapter-claude-sdk@0.7.46

## 0.3.15

### Patch Changes

- Updated dependencies [5a4953d]
  - @agentproto/harness@4.5.1
  - @agentproto/adapter-claude-sdk@0.7.45

## 0.3.14

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [d257ebc]
- Updated dependencies [0223ee2]
- Updated dependencies [e84f1d2]
- Updated dependencies [ba0bee4]
  - @agentproto/harness@4.5.0
  - @agentproto/adapter-claude-sdk@0.7.44
  - @agentproto/provider-presets@0.7.4

## 0.3.13

### Patch Changes

- 74b5f86: Run every harness adapter on the latest upstream release. claude-agent-acp 0.114.0, Copilot CLI 1.0.118, Gemini CLI 0.71.1 (spawned with `--acp`), pi 1.7.0, OpenClaw 2026.11.13, opencode 1.19.6 and mastracode 0.50.3 are now pinned (npx target or npm install) with a matching version_check guard; codex's exact guard is resynced to 2.12.1. In-process adapters move to @mastra/core 1.86.0 (memory 1.41.3, libsql 1.32.0, mastracode 0.50.3) and the ACP SDK 1.9 line. The Mastra event mapper (harness, mastra-controller, mastra-agent) now reads the id-addressed `message_update` deltas of @mastra/core 1.86 and mastracode 0.50, which streamed no text before; mastra-agent keys each controller session on the ACP session id, and mastra-controller no longer closes an aborted run as completed.
- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [74b5f86]
- Updated dependencies [d4fc593]
  - @agentproto/adapter-claude-sdk@0.7.43
  - @agentproto/harness@4.4.2
  - @agentproto/provider-presets@0.7.3

## 0.3.12

### Patch Changes

- @agentproto/adapter-claude-sdk@0.7.42
- @agentproto/harness@4.4.1

## 0.3.11

### Patch Changes

- Updated dependencies [724c77c]
- Updated dependencies [ad0fe72]
  - @agentproto/harness@4.4.0
  - @agentproto/adapter-claude-sdk@0.7.41

## 0.3.10

### Patch Changes

- Updated dependencies [f4a1f64]
  - @agentproto/harness@4.3.0
  - @agentproto/adapter-claude-sdk@0.7.40

## 0.3.9

### Patch Changes

- Updated dependencies [d33d2e4]
- Updated dependencies [468cbc4]
  - @agentproto/harness@4.2.0
  - @agentproto/adapter-claude-sdk@0.7.39

## 0.3.8

### Patch Changes

- Updated dependencies [8e61d2f]
  - @agentproto/adapter-claude-sdk@0.7.38

## 0.3.7

### Patch Changes

- Updated dependencies [5b792bc]
- Updated dependencies [d1b33fa]
- Updated dependencies [89258dd]
  - @agentproto/harness@4.1.0
  - @agentproto/adapter-claude-sdk@0.7.37
  - @agentproto/provider-presets@0.7.2

## 0.3.6

### Patch Changes

- 44277f5: Docs: a cloud spawn's `model` does apply (through `ANTHROPIC_MODEL`), the account is always the daemon user's claude.ai login (`access`, slots and presets are skipped), and a `claude setup-token` credential cannot create cloud sessions.
  - @agentproto/adapter-claude-sdk@0.7.36

## 0.3.5

### Patch Changes

- Updated dependencies [c6d6c8f]
- Updated dependencies [f001d73]
  - @agentproto/harness@4.0.0
  - @agentproto/adapter-claude-sdk@0.7.35

## 0.3.4

### Patch Changes

- Updated dependencies [ae6751d]
  - @agentproto/harness@3.1.0
  - @agentproto/adapter-claude-sdk@0.7.34

## 0.3.3

### Patch Changes

- Updated dependencies [40c527a]
  - @agentproto/adapter-claude-sdk@0.7.33
  - @agentproto/harness@3.0.1

## 0.3.2

### Patch Changes

- c53688d: Remove the `defineAgentCli` export from `@agentproto/harness` (it aliased `defineHarness`; use `defineHarness`) and the `defineAgencyV2` export from `@agentproto/agency` (it aliased `defineAgency`; use `defineAgency`). The nine deprecated re-export shim packages are deleted from the repo; use their replacements (`provider-kit`, `agency`, `app`, `doctype`, `harness`, `inference-endpoint`, `bridge`, `pairing`, `processor`). The in-repo adapters and the CLI now call `defineHarness`; no behaviour change.
- e7bda96: Fix the Claude Cloud CI lane losing its first `turn-end`. `sessions wait` now accepts `--since <seq>` so a spawn-then-wait caller can replay a turn that finished before the wait process started. The adapter also pre-trusts its cwd without risking the user's config (atomic write, skipped when already trusted, never overwritten on a parse failure) and re-answers a trust dialog that re-renders until it is accepted, so `claude --cloud` cannot stall on the folder-trust prompt.
- Updated dependencies [68c476e]
- Updated dependencies [da71f8c]
- Updated dependencies [0e0fd10]
- Updated dependencies [c350f3a]
- Updated dependencies [c53688d]
- Updated dependencies [f1dab61]
- Updated dependencies [dd134f4]
- Updated dependencies [c350f3a]
- Updated dependencies [30961a9]
- Updated dependencies [dd134f4]
- Updated dependencies [30961a9]
  - @agentproto/harness@3.0.0
  - @agentproto/adapter-claude-sdk@0.7.32

## 0.3.1

### Patch Changes

- 7a90c4b: AIP-45 step 2 of 2: the runner formerly published as `@agentproto/driver-agent-cli` now ships as `@agentproto/harness` (on npm since 2.15.0). It gains `defineHarness`, an alias of `defineAgentCli` registered as the AIP-70 `harness/v1` entry, and `SPEC_NAME` is `harness/v1`.

  Users of the old session presets move to `@agentproto/session-presets`; users of `@agentproto/driver-agent-cli` move to `@agentproto/harness` (same API, `defineHarness` added). `@agentproto/driver-agent-cli` stays published as a deprecated shim that re-exports the harness package unchanged, so existing installs keep working.

  The switched dependents only rename their dependency and import specifiers, hence the patch bumps.

- Updated dependencies [7a90c4b]
- Updated dependencies [8d8c10c]
- Updated dependencies [84ac51b]
  - @agentproto/harness@2.16.0
  - @agentproto/adapter-claude-sdk@0.7.31
  - @agentproto/provider-presets@0.7.2

## 0.3.0

### Minor Changes

- 8954bba: Claude Code cloud sessions can now run on a workspace's declared remote (`workspaces.json` → `remote`, set with `agentproto workspace remote set`), the same way a sandbox spawn gets its checkout. You no longer need a local clean, pushed clone.

  `@agentproto/runtime`: a `cloud` spawn (and its restart) on a workspace with a declared `remote` passes the url, branch and a checkout dir inside the session's isolated config dir to the relay. A `credentialRef` is resolved from the keychain into `AGENTPROTO_GIT_TOKEN`; a ref that resolves to nothing refuses the spawn (`cloud_spawn_refused`, field `workspace.remote.credentialRef`). New `cloudRepoSpawnEnv` / `cloudRepoCheckoutDir` helpers.

  `@agentproto/adapter-claude-code-cloud`: new `materializeRepoCheckout`. With `AGENTPROTO_CLOUD_REPO_URL` + `AGENTPROTO_CLOUD_REPO_DIR` set, `session/new` and `session/load` shallow-clone `origin/<branch>`, or fetch and hard-reset an existing checkout. That checkout must pass the usual AIP-66 §3 validation, and `claude --cloud` then runs from it. The git token is only ever read by a per-command credential helper and is removed from the vendor CLI's env.

- 8954bba: Cloud sessions can run on a workspace's declared remote instead of requiring a local clean clone. The runtime passes the remote URL, branch and an isolated checkout dir (plus a keychain-resolved git token when a `credentialRef` is set) to the relay; the adapter materializes a clean `origin/<branch>` checkout and validates it under AIP-66 §3 before running the vendor CLI.

### Patch Changes

- Updated dependencies [c14b061]
  - @agentproto/driver-agent-cli@2.15.0
  - @agentproto/adapter-claude-sdk@0.7.30

## 0.2.5

### Patch Changes

- Updated dependencies [b2593c3]
  - @agentproto/driver-agent-cli@2.14.0
  - @agentproto/adapter-claude-sdk@0.7.29

## 0.2.4

### Patch Changes

- 305199d: AIP-66 cloud spawn model + error detail.

  The `claude-code-cloud` manifest now declares a free-form string `model` option (applied via `ANTHROPIC_MODEL` env on the relay's claude children — the same channel the local `claude-code` adapter uses), so `agent_start { cloud: "anthropic", adapter: "claude-code-cloud", model: "claude-opus-5-5" }` no longer fails with `[unknown_option at config.options.model] Option 'model' is not declared by manifest 'claude-code-cloud'. Known options: (none)`. Omitting `model` still leaves the vendor's own default in place; no curated `models` menu is added (the vendor bills its own models, AIP-66 §4).

  The ACP client no longer swallows the cause of a refused spawn/turn behind a bare "Internal error": the SDK maps a server-side handler throw to a JSON-RPC `-32603` whose message is just "Internal error" and keeps the real reason only in `error.data.details` (a missing claude.ai credential, an unpushed checkout, a vendor API error, …). `newSession` / `loadSession` / prompt turn errors now surface that detail in the message (carrying the `-32603` code through), so the host shows the actual refusal.

- 305199d: AIP-66 cloud spawn `model` option + richer ACP error detail.

  `claude-code-cloud` now declares a free-form string `model` option, applied via the `ANTHROPIC_MODEL` env var on the relay's claude children (the same channel the local `claude-code` adapter uses), so `agent_start` naming a model no longer fails with `unknown_option`. Omitting it leaves the vendor's own default in place and no curated `models` menu is added (the vendor bills its own models, AIP-66 §4).

  The ACP client now surfaces the cause of a refused spawn/turn hidden behind a bare JSON-RPC `-32603` "Internal error": `newSession` / `loadSession` / prompt-turn errors include the human-readable `error.data.details` in the message while carrying the `-32603` code through, so a host that reads only `error.message` shows the real refusal (missing credential, unpushed checkout, vendor API error) instead of a bare "Internal error".
  - @agentproto/adapter-claude-sdk@0.7.28
  - @agentproto/driver-agent-cli@2.13.3

## 0.2.3

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/adapter-claude-sdk@0.7.27
  - @agentproto/driver-agent-cli@2.13.2
  - @agentproto/provider-presets@0.7.1

## 0.2.2

### Patch Changes

- @agentproto/adapter-claude-sdk@0.7.26

## 0.2.1

### Patch Changes

- 14018fe: Document that Claude Code Cloud supports `session/load` to re-attach persisted vendor sessions.
- 691ff00: Refresh an expired claude.ai OAuth login (via `claude -p`) and drop the stale keychain credential cache before retrying, so a re-attach after the token expired no longer 401s
- f316183: Detect the first-run folder-trust prompt through the cursor-column escapes the claude TUI draws it with — normalize PTY output (CSI/OSC/lone-ESC → spaces) before every TUI regex, so `claude --cloud` no longer stalls to its 120s timeout in a never-trusted folder. The PTY timeout error now carries a short ANSI-stripped tail of the stalled screen.
- Updated dependencies [a21b38b]
- Updated dependencies [6796022]
- Updated dependencies [c6ac536]
  - @agentproto/driver-agent-cli@2.13.1
  - @agentproto/adapter-claude-sdk@0.7.25

## 0.2.0

### Minor Changes

- 5982c03: AIP-66 re-attach + adapter discoverability: the claude-code-cloud relay now advertises ACP `session/load` and implements it — the host hands back the vendor session id persisted on `meta.cloud.sessionId`, `session/load` ADOPTS it (repo-source validated first, an id that isn't `session_`/`cse_` fails closed), pre-marks the vendor's existing events so only the next turn's own `result` can end it, and the subsequent prompt goes through `sendPrompt` (`claude -p --cloud <id>`), never `startCloudSession` — a resumed relay can no longer start a replacement vendor session (AIP-66 §5). The learned identity is reported to the host through the `AGENTPROTO_CLOUD_SESSION_META_FILE` side file as exactly `{ vendor, sessionId, url }` (atomic temp+rename, best-effort), preserving an existing URL across a re-attach; the vendor's OAuth credential never enters it, logs or events (AIP-66 §8). The CLI lists `claude-code-cloud` in the bundled adapter catalog (`agentproto install` picker) and carries `@agentproto/adapter-claude-code-cloud` as a devDependency so the slug resolves like every other first-party adapter.
- e446d17: feat(adapter-claude-code-cloud): new AIP-66 managed cloud agent adapter for Anthropic Claude Code cloud sessions — the first vendor binding of the `cloud:<vendor>` execution target. The vendor owns the machine and the harness (no agentproto daemon runs inside), so the adapter relays rather than runs: first ACP prompt → `claude --cloud "<prompt>"` under a PTY (`node-pty`, answering the first-run folder-trust prompt, 120s cap), later prompts → `claude -p "<text>" --cloud <session id>` (send-only), then polls the undocumented sessions API (`GET /v1/code/sessions/{id}/events`, 2s backing off to 10s) until a NEW vendor `result` event — a turn ends ONLY on the vendor's end-of-turn event (AIP-66 §6), never a timer. Event payloads ARE Claude Code stream-json SDK messages, so the stream-json → ACP mapping reuses `@agentproto/adapter-claude-sdk`'s mappers (assistant text → `agent_message_chunk`, tool_use → `tool_call`, tool_result → `tool_call_update`) — not forked. The `result` event's `total_cost_usd` + `usage` become an ACP `usage_update`; a result without usage emits none (unmeasured, never zero — AIP-66 §7). `session/new` refuses per AIP-66 §3 before any vendor side effect: non-git cwd, dirty tree, missing `origin` remote, unpushed HEAD; and refuses `mcpServers` (§4 backstop; the manifest documents the full refused-field set: sandbox, worktree, commandSandbox, mcpServers, daemonMount, bundles, browser, appServe, inference). `session/cancel` reports unsupported (no vendor interrupt verb). Sessions API client (`src/sessions-api.ts`) takes an injectable fetch + `CredentialSource` (macOS keychain `Claude Code-credentials` → `.claudeAiOauth.accessToken` + org from `~/.claude.json`, or `CLAUDE_CLOUD_OAUTH_TOKEN`/`CLAUDE_CLOUD_ORG_UUID` env), normalizes `session_`/`cse_` ids, round-trips `resume_cursor`, re-reads the credential exactly once on 401 then fails with a `claude auth login` hint — the token is never logged or persisted (§8). Every claude child gets `ANTHROPIC_API_KEY` + the Bedrock/Vertex/Foundry/… redirect toggles scrubbed from its env, and a preflight (`claude auth status`) refuses api_key auth or a logged-out CLI before any side effect. Manifest: slug `claude-code-cloud`, protocol acp, harness label `claude-code`, no model menu (the vendor picks the model); spawned as `node bin/claude-code-cloud-acp.mjs` over stdio JSON-RPC.
- e446d17: New AIP-66 managed cloud agent adapter for Claude Code cloud sessions.

### Patch Changes

- c7a240b: AIP-66 cloud review follow-ups. Runtime: `watchCloudSessionMeta` now only learns a meta file whose `vendor` matches the watch (a file written for another vendor is ignored and the watch keeps polling). Adapter: `session/load` validates the session id before the repo source, so a malformed id reports its own error first; `#seedSeenEvents` pages through the whole vendor history via `resume_cursor` (bounded at 50 pages) so every pre-existing event — including an older `result` — is pre-marked, leaving `pollCursor` at the newest position the normal poll loop resumes from.
- 1576bbb: AIP-66 cloud observe fixes. Adapter: the events cursor pages BACKWARD in time (no cursor = newest page; `resume_cursor` = the oldest `sequence_num` on the page, passed back returns the next OLDER page), so `#observeTurn` no longer uses a forward `cursor`/seen-id set — it tracks a per-session `lastSeq`, polls the newest page each tick, walks `cursor` backward only as far as needed (capped at 20 pages/tick), projects new events in ascending `sequence_num` order, and ends a turn only on a vendor `result` whose seq is above the high-water recorded before the prompt. `session/load` seeds `lastSeq` from one newest-page GET (the forward-paging loop and `SEED_EVENT_PAGES_LIMIT` are gone), and the `CloudSessionEvent`/page types now carry `sequence_num`, `source` and `next_cursor`. Runtime: the cloud-spawn refusal message is no longer double-prefixed with `agent_start:`, and `resolveCloudSpawn` records the vendor's harness (`claude-code`) on the descriptor instead of the local relay adapter slug (`claude-code-cloud`) — the adapter stays `claude-code-cloud` (AIP-66 §2).
