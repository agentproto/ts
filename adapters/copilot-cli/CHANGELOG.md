# @agentproto/adapter-copilot-cli

## 0.5.18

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

## 0.5.17

### Patch Changes

- Updated dependencies [86a79f0]
- Updated dependencies [0299a1a]
  - @agentproto/harness@4.9.0

## 0.5.16

### Patch Changes

- Updated dependencies [85b48b6]
- Updated dependencies [fae136d]
- Updated dependencies [d900260]
- Updated dependencies [632c447]
- Updated dependencies [16ee026]
  - @agentproto/harness@4.8.0

## 0.5.15

### Patch Changes

- Updated dependencies [dba8709]
- Updated dependencies [3287630]
- Updated dependencies [e060aed]
- Updated dependencies [f21f816]
- Updated dependencies [e47c53b]
- Updated dependencies [cf7e855]
- Updated dependencies [df8cc7a]
  - @agentproto/harness@4.7.0

## 0.5.14

### Patch Changes

- 01d9736: Bump adapter npm pins to the latest minor/patch (smoke tested on the update PR).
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
  - @agentproto/harness@4.6.0

## 0.5.13

### Patch Changes

- @agentproto/harness@4.5.6

## 0.5.12

### Patch Changes

- @agentproto/harness@4.5.5

## 0.5.11

### Patch Changes

- 9eca1a9: Bump adapter npm pins to the latest minor/patch (smoke tested on the update PR).
- Updated dependencies [44f0b6c]
- Updated dependencies [0a6d9f8]
- Updated dependencies [3de5698]
  - @agentproto/harness@4.5.4

## 0.5.10

### Patch Changes

- 5291832: Bump adapter npm pins to the latest minor/patch (smoke tested on the update PR).

## 0.5.9

### Patch Changes

- Updated dependencies [4200dbc]
- Updated dependencies [386d931]
  - @agentproto/harness@4.5.3

## 0.5.8

### Patch Changes

- 8cb97cc: Bump adapter npm pins to the latest minor/patch (smoke tested on the update PR).
- Updated dependencies [6feca8c]
  - @agentproto/harness@4.5.2

## 0.5.7

### Patch Changes

- Updated dependencies [5a4953d]
  - @agentproto/harness@4.5.1

## 0.5.6

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [d257ebc]
- Updated dependencies [0223ee2]
- Updated dependencies [e84f1d2]
- Updated dependencies [ba0bee4]
  - @agentproto/harness@4.5.0

## 0.5.5

### Patch Changes

- 74b5f86: Run every harness adapter on the latest upstream release. claude-agent-acp 0.114.0, Copilot CLI 1.0.118, Gemini CLI 0.71.1 (spawned with `--acp`), pi 1.7.0, OpenClaw 2026.11.13, opencode 1.19.6 and mastracode 0.50.3 are now pinned (npx target or npm install) with a matching version_check guard; codex's exact guard is resynced to 2.12.1. In-process adapters move to @mastra/core 1.86.0 (memory 1.41.3, libsql 1.32.0, mastracode 0.50.3) and the ACP SDK 1.9 line. The Mastra event mapper (harness, mastra-controller, mastra-agent) now reads the id-addressed `message_update` deltas of @mastra/core 1.86 and mastracode 0.50, which streamed no text before; mastra-agent keys each controller session on the ACP session id, and mastra-controller no longer closes an aborted run as completed.
- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [74b5f86]
- Updated dependencies [d4fc593]
  - @agentproto/harness@4.4.2

## 0.5.4

### Patch Changes

- @agentproto/harness@4.4.1

## 0.5.3

### Patch Changes

- Updated dependencies [724c77c]
- Updated dependencies [ad0fe72]
  - @agentproto/harness@4.4.0

## 0.5.2

### Patch Changes

- Updated dependencies [f4a1f64]
  - @agentproto/harness@4.3.0

## 0.5.1

### Patch Changes

- Updated dependencies [d33d2e4]
- Updated dependencies [468cbc4]
  - @agentproto/harness@4.2.0

## 0.5.0

### Minor Changes

- 2727165: Bring the `copilot-cli` harness up to date with Copilot CLI 1.0.113. The ACP client now resolves the reasoning-effort config id from the session's advertised `configOptions` (`effort`, then `reasoning_effort`, then the `thought_level` category) instead of hard-coding `effort`, which Copilot rejects — so the requested effort is no longer silently dropped on Copilot, both at session start and for a mid-session `agent_set_effort` (Claude, Codex and OpenCode keep `effort`). The Copilot harness now declares its real model menu (`mai-code-2`, `claude-sonnet-5.5`, …) instead of an empty `modelCount`, declares `multimodal: true` (image prompt proved live), and documents the agent / plan / autopilot modes, the `reasoning_effort` id and that two concurrent prompts cancel each other (`steering: false` is correct). Docs and metadata are marked verified on 1.0.113.

### Patch Changes

- d1b33fa: A session can now change its own model or harness and run its own harness commands.

  - New MCP tool `session_handoff` (callable on the caller itself): hands the work to another model and/or harness. The successor takes the label, parent, children, follows and the declared succession (`succeeds`); the source is closed only after the successor is confirmed running. `context` picks what travels: `handoff-summary` (default; status plus the previous session id and a `transcript_read` pointer), `harness-compact` (native `/compact`, then the model switch) or `none` (model switch in place, no new session). Model policy and auth-profile allow-lists are enforced with an explicit `model_refused`.
  - New MCP tool `session_command_self`: queues a harness slash-command (`/compact`, `/clear`, `/model x`, ...) on the caller's own prompt queue, run when its current turn ends. Gated by an allow-list in the adapter manifest (`capabilities.selfCommands`, config `acpAgents.*.self_commands`; only the confirmed `compact`/`compress`/`model` are declared) and by the commands the harness advertises; `compactRequiresOperator` still applies.

- 069a055: Slim `session_handoff`: no `full-resume` mode, the new-session case reuses `session_continue_fresh`'s path, and every continuation prompt now points at `transcript_read` for the previous session. `harness-compact` is source-less for an operator call (honours `compactRequiresOperator`) and refuses when the harness doesn't advertise the compact command; a self-handoff reports `sourceClosePending`. Adapter manifests declare only the confirmed `selfCommands` (`compact`; hermes `compress`, `model`).
- Updated dependencies [5b792bc]
- Updated dependencies [d1b33fa]
  - @agentproto/harness@4.1.0

## 0.4.4

### Patch Changes

- Updated dependencies [c6d6c8f]
- Updated dependencies [f001d73]
  - @agentproto/harness@4.0.0

## 0.4.3

### Patch Changes

- Updated dependencies [ae6751d]
  - @agentproto/harness@3.1.0

## 0.4.2

### Patch Changes

- @agentproto/harness@3.0.1

## 0.4.1

### Patch Changes

- c53688d: Remove the `defineAgentCli` export from `@agentproto/harness` (it aliased `defineHarness`; use `defineHarness`) and the `defineAgencyV2` export from `@agentproto/agency` (it aliased `defineAgency`; use `defineAgency`). The nine deprecated re-export shim packages are deleted from the repo; use their replacements (`provider-kit`, `agency`, `app`, `doctype`, `harness`, `inference-endpoint`, `bridge`, `pairing`, `processor`). The in-repo adapters and the CLI now call `defineHarness`; no behaviour change.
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

## 0.4.0

### Minor Changes

- c9247fe: Declare the native hook capabilities of the Gemini CLI and GitHub Copilot CLI harnesses under `capabilities.hooks`.
- c9247fe: Declare the native hook capabilities of the Gemini CLI and GitHub Copilot CLI harnesses under `capabilities.hooks`, mirroring the action-hooks capability matrix.

### Patch Changes

- 7a90c4b: AIP-45 step 2 of 2: the runner formerly published as `@agentproto/driver-agent-cli` now ships as `@agentproto/harness` (on npm since 2.15.0). It gains `defineHarness`, an alias of `defineAgentCli` registered as the AIP-70 `harness/v1` entry, and `SPEC_NAME` is `harness/v1`.

  Users of the old session presets move to `@agentproto/session-presets`; users of `@agentproto/driver-agent-cli` move to `@agentproto/harness` (same API, `defineHarness` added). `@agentproto/driver-agent-cli` stays published as a deprecated shim that re-exports the harness package unchanged, so existing installs keep working.

  The switched dependents only rename their dependency and import specifiers, hence the patch bumps.

- Updated dependencies [7a90c4b]
- Updated dependencies [8d8c10c]
- Updated dependencies [84ac51b]
  - @agentproto/harness@2.16.0

## 0.3.10

### Patch Changes

- Updated dependencies [c14b061]
  - @agentproto/driver-agent-cli@2.15.0

## 0.3.9

### Patch Changes

- Updated dependencies [b2593c3]
  - @agentproto/driver-agent-cli@2.14.0

## 0.3.8

### Patch Changes

- @agentproto/driver-agent-cli@2.13.3

## 0.3.7

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/driver-agent-cli@2.13.2

## 0.3.6

### Patch Changes

- Updated dependencies [a21b38b]
- Updated dependencies [6796022]
- Updated dependencies [c6ac536]
  - @agentproto/driver-agent-cli@2.13.1

## 0.3.5

### Patch Changes

- 5d2f4b3: Harness freshness + safe upgrades: `agentproto harness outdated|check|upgrade`. Adapters can now declare an AIP-45 `upgrade` block (latest-version source, in-place upgrade argv, optional exact-version rollback); the six globally-installed harnesses (opencode, hermes, gemini, pi, mastracode, copilot-cli) declare one. `upgrade` re-runs an ACP smoke probe (initialize + session/new, no prompt) after every upgrade and rolls back to the recorded previous version when it fails, guarded by the `version_check.range` check and a live-daemon-session check (both bypassable with `--force`).
- Updated dependencies [24f1cf5]
- Updated dependencies [5d2f4b3]
- Updated dependencies [e1a291b]
- Updated dependencies [c1e3dfd]
  - @agentproto/driver-agent-cli@2.13.0

## 0.3.4

### Patch Changes

- Updated dependencies [245ece0]
  - @agentproto/driver-agent-cli@2.12.0

## 0.3.3

### Patch Changes

- Updated dependencies [7eea847]
  - @agentproto/driver-agent-cli@2.11.0

## 0.3.2

### Patch Changes

- Updated dependencies [00fed67]
- Updated dependencies [c982376]
- Updated dependencies [00fed67]
  - @agentproto/driver-agent-cli@2.10.0

## 0.3.1

### Patch Changes

- Updated dependencies [4c9745d]
- Updated dependencies [91630ea]
  - @agentproto/driver-agent-cli@2.9.0

## 0.3.0

### Minor Changes

- 5787677: Declare own-login auth for copilot-cli, antigravity, mastracode-inprocess

### Patch Changes

- Updated dependencies [f4ac811]
- Updated dependencies [58d5a41]
  - @agentproto/driver-agent-cli@2.8.0

## 0.2.2

### Patch Changes

- @agentproto/driver-agent-cli@2.7.1

## 0.2.1

### Patch Changes

- Updated dependencies [a878968]
  - @agentproto/driver-agent-cli@2.7.0

## 0.2.0

### Minor Changes

- b6c356e: Add @agentproto/adapter-copilot-cli (GitHub Copilot CLI ACP adapter)

### Patch Changes

- Updated dependencies [85051ab]
  - @agentproto/driver-agent-cli@2.6.4
