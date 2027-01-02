# @agentproto/adapter-claude-code

## 2.13.0

### Minor Changes

- acecea5: A claude-code session on your own Claude login now runs the `claude` program you installed, not the copy bundled with the Agent SDK (`CLAUDE_CODE_EXECUTABLE`). If it is missing or older than 2.1.327, the start fails and says what to run. API keys, stored tokens, gateways, confined sessions, remote boxes and sessions without built-in tools keep the bundled copy. The session descriptor's new `program` field says which one runs, and why.

  Adapter manifests can declare this with `userProgram`.

- c96b589: Agent cards can declare `metadata.agentproto.nativeTools: web-search`, keeping web search as the session's only built-in tool. Claude Code starts with `tools: ["WebSearch"]` (not `WebFetch`, files, shell or sub-agents), allows `WebSearch` in its settings so no permission prompt stops an unattended session, and keeps `strictMcpConfig: true`; every other harness refuses the mode with `native_tools_unenforceable`. The restriction stays with the session across restart, resume, continuation and handoff, and a child of a `none` session stays `none`. Older daemons refuse the new value as `agent_native_tools_invalid`.

### Patch Changes

- e037439: Bump the claude-code adapter pin to 0.120.1, and record that running without built-in tools was proven on that version (new session and resumed one).
- bd01e13: Adapter `version_check` probes now fall back to the system npm prefix (`/usr`) when the package is not found in the user's default global prefix, so a globally installed harness is still found when the sandbox image gives the unprivileged user a different writable npm prefix.
- Updated dependencies [9dfc93a]
- Updated dependencies [81e4ee5]
- Updated dependencies [8370638]
- Updated dependencies [efe3afa]
- Updated dependencies [f4bac7b]
- Updated dependencies [acecea5]
- Updated dependencies [76a6214]
- Updated dependencies [9e39c3f]
- Updated dependencies [0af3623]
- Updated dependencies [bc5b2d8]
- Updated dependencies [4119b17]
- Updated dependencies [ad8f80d]
- Updated dependencies [4f277bd]
- Updated dependencies [415e1d1]
- Updated dependencies [820f261]
- Updated dependencies [c96b589]
- Updated dependencies [95c5305]
- Updated dependencies [4e6578a]
- Updated dependencies [e22e165]
  - @agentproto/harness@4.10.0
  - @agentproto/model-catalog@0.23.0

## 2.12.0

### Minor Changes

- 86a79f0: Claude Code sessions use Claude Code's own login instead of a short-lived token read out of it, so a long session no longer ends up signed out when that token expires. A session confined by the filesystem policy, a sandbox box and an explicitly configured token keep the injected token. `agentproto auth connect start claude` logs Claude in without a terminal: open the link, then hand the code the page shows to `agentproto auth connect input <id>` (or `POST /auth/logins/:id/input`). `auth` now shows the Claude account and the real end of its login. A stored Claude login that cannot be read (locked keychain, file without permission) and an API key kept by Claude Code are no longer taken for an absence: they are left alone unless replacing them is asked for.

### Patch Changes

- Updated dependencies [ca53b80]
- Updated dependencies [86a79f0]
- Updated dependencies [0299a1a]
  - @agentproto/model-catalog@0.22.2
  - @agentproto/harness@4.9.0

## 2.11.1

### Patch Changes

- Updated dependencies [85b48b6]
- Updated dependencies [79f2be7]
- Updated dependencies [fae136d]
- Updated dependencies [d900260]
- Updated dependencies [632c447]
- Updated dependencies [16ee026]
  - @agentproto/harness@4.8.0
  - @agentproto/model-catalog@0.22.1

## 2.11.0

### Minor Changes

- dba8709: An agent card can now say that its agent has none of the coding agent's built-in tools, only the daemon tools it lists: `metadata.agentproto.nativeTools: none`, next to a `tools` list. The daemon starts Claude Code, Codex and OpenCode that way and refuses any harness, or any harness version, that cannot do it (`native_tools_unenforceable`). The setting stays with the session on a restart, a resume, a continuation and a handoff.

### Patch Changes

- Updated dependencies [dba8709]
- Updated dependencies [3287630]
- Updated dependencies [e060aed]
- Updated dependencies [f21f816]
- Updated dependencies [e47c53b]
- Updated dependencies [cf7e855]
- Updated dependencies [df8cc7a]
  - @agentproto/harness@4.7.0
  - @agentproto/model-catalog@0.22.0

## 2.10.0

### Minor Changes

- 4a0f857: Report whether output token counts include reasoning for Claude Code, OpenCode, and Codex. Session usage exposes the corresponding text token count when the split is known.

### Patch Changes

- 01d9736: Bump adapter npm pins to the latest minor/patch (smoke tested on the update PR).
- c3568c0: Bump adapter npm pins to the latest minor/patch (smoke tested on the update PR).
- Updated dependencies [237326c]
- Updated dependencies [47e0dfa]
- Updated dependencies [63da4cd]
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
- Updated dependencies [d49e43b]
- Updated dependencies [a5387e7]
- Updated dependencies [aacd032]
- Updated dependencies [e26a575]
  - @agentproto/harness@4.6.0
  - @agentproto/model-catalog@0.22.0

## 2.9.17

### Patch Changes

- Updated dependencies [14fd16d]
- Updated dependencies [c037e3e]
- Updated dependencies [92c7ad7]
  - @agentproto/model-catalog@0.21.0
  - @agentproto/harness@4.5.6

## 2.9.16

### Patch Changes

- Updated dependencies [13bf660]
- Updated dependencies [4697000]
  - @agentproto/model-catalog@0.20.0
  - @agentproto/harness@4.5.5

## 2.9.15

### Patch Changes

- Updated dependencies [44f0b6c]
- Updated dependencies [1f81d2d]
- Updated dependencies [0a6d9f8]
- Updated dependencies [1de6db6]
- Updated dependencies [3de5698]
  - @agentproto/harness@4.5.4
  - @agentproto/model-catalog@0.19.1

## 2.9.14

### Patch Changes

- 5291832: Bump adapter npm pins to the latest minor/patch (smoke tested on the update PR).
- 954ec48: Group the runtime's tool framework into `tools/` and its authorization model into `permissions/`. Pure move: no behaviour change, no shim at the old paths; the internal import paths in the CLI, the Claude Code adapter and two reference docs follow the new locations.
- Updated dependencies [47e0e0f]
- Updated dependencies [f14cc9f]
  - @agentproto/model-catalog@0.19.0

## 2.9.13

### Patch Changes

- 4200dbc: A legacy permission id passed as `mode` is honoured again. `agent_start({ mode: "bypass-permissions" })` used to spawn with no posture (the harness dropped the id as a no-op), and the harness spelling `mode: "bypassPermissions"` failed with `unknown_mode`. Legacy route/posture ids now match regardless of case and separators (`canonicalLegacyModeId`, exported from `@agentproto/harness`), and the spawn path lifts a legacy permission mode onto `posture` when the caller gave none; an explicit `posture` still wins. The claude-code manifest doc now lists only the `lean` mode, like the live manifest, and documents `posture` for permissions.
- Updated dependencies [ec159f9]
- Updated dependencies [b5c61ba]
- Updated dependencies [4200dbc]
- Updated dependencies [386d931]
- Updated dependencies [f2a780e]
  - @agentproto/model-catalog@0.18.0
  - @agentproto/harness@4.5.3

## 2.9.12

### Patch Changes

- Updated dependencies [f6d0d13]
  - @agentproto/model-catalog@0.17.6

## 2.9.11

### Patch Changes

- 0994a9b: Sync stale documentation with the latest release: claude-code default model `claude-sonnet-5-5`, the `jury` CLI verb and MCP tools, `conversation_*` tools, `app_run` bundles, and the app-client `sendMessage` / `canDraftMessage` API.

## 2.9.10

### Patch Changes

- 8cb97cc: Bump adapter npm pins to the latest minor/patch (smoke tested on the update PR).
- 011984f: A model-less spawn of a fixed-provider adapter now runs the manifest's declared default model instead of whatever the vendor CLI picks for the account. The claude-code manifest default is repointed at the platform-wide Anthropic default (`claude-sonnet-5-5`) instead of the stale `claude-sonnet-5`.
- Updated dependencies [d0dd0df]
- Updated dependencies [6feca8c]
  - @agentproto/model-catalog@0.17.5
  - @agentproto/harness@4.5.2

## 2.9.9

### Patch Changes

- Updated dependencies [af78dae]
  - @agentproto/model-catalog@0.17.4

## 2.9.8

### Patch Changes

- Updated dependencies [a9c5361]
- Updated dependencies [5a4953d]
  - @agentproto/model-catalog@0.17.3
  - @agentproto/harness@4.5.1

## 2.9.7

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [d257ebc]
- Updated dependencies [0223ee2]
- Updated dependencies [e84f1d2]
- Updated dependencies [ba0bee4]
  - @agentproto/harness@4.5.0
  - @agentproto/model-catalog@0.17.2
  - @agentproto/provider-presets@0.7.4

## 2.9.6

### Patch Changes

- 1a3e72e: Bump adapter npm pins to the latest minor/patch (smoke tested on the update PR).
- 74b5f86: Run every harness adapter on the latest upstream release. claude-agent-acp 0.114.0, Copilot CLI 1.0.118, Gemini CLI 0.71.1 (spawned with `--acp`), pi 1.7.0, OpenClaw 2026.11.13, opencode 1.19.6 and mastracode 0.50.3 are now pinned (npx target or npm install) with a matching version_check guard; codex's exact guard is resynced to 2.12.1. In-process adapters move to @mastra/core 1.86.0 (memory 1.41.3, libsql 1.32.0, mastracode 0.50.3) and the ACP SDK 1.9 line. The Mastra event mapper (harness, mastra-controller, mastra-agent) now reads the id-addressed `message_update` deltas of @mastra/core 1.86 and mastracode 0.50, which streamed no text before; mastra-agent keys each controller session on the ACP session id, and mastra-controller no longer closes an aborted run as completed.
- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [7b7be14]
- Updated dependencies [74b5f86]
- Updated dependencies [d4fc593]
  - @agentproto/model-catalog@0.17.1
  - @agentproto/harness@4.4.2
  - @agentproto/provider-presets@0.7.3

## 2.9.5

### Patch Changes

- Updated dependencies [4b307d0]
- Updated dependencies [42ab0c0]
  - @agentproto/model-catalog@0.17.0
  - @agentproto/harness@4.4.1

## 2.9.4

### Patch Changes

- Updated dependencies [724c77c]
- Updated dependencies [ad0fe72]
  - @agentproto/harness@4.4.0

## 2.9.3

### Patch Changes

- Updated dependencies [f4a1f64]
  - @agentproto/harness@4.3.0

## 2.9.2

### Patch Changes

- Updated dependencies [537e9ef]
- Updated dependencies [d33d2e4]
- Updated dependencies [468cbc4]
  - @agentproto/model-catalog@0.16.2
  - @agentproto/harness@4.2.0

## 2.9.1

### Patch Changes

- 9d74d76: Bump adapter npm pins to the latest minor/patch (smoke tested on the update PR).
- Updated dependencies [b84d691]
  - @agentproto/model-catalog@0.16.1

## 2.9.0

### Minor Changes

- fb34c1f: Native-TUI terminal sessions (`claude`, `codex`, `opencode`, `hermes` run in a PTY) now carry model, tokens and cost like agent-cli sessions. Once the PTY is linked to its provider conversation, the daemon polls that harness's own usage journal (Claude Code transcript JSONL, Codex rollout `token_count`, `opencode.db`, hermes `state.db`) and prices the tokens against the model catalog. New `billing` (`subscription` | `api-key` | `free` | `unknown`) and `paidCostUsd` fields keep `costUsd` as the value at API price and report what the account actually pays (0 on a subscription or free model). The Claude Code and OpenCode usage readers also return the session's model.

### Patch Changes

- d1b33fa: A session can now change its own model or harness and run its own harness commands.

  - New MCP tool `session_handoff` (callable on the caller itself): hands the work to another model and/or harness. The successor takes the label, parent, children, follows and the declared succession (`succeeds`); the source is closed only after the successor is confirmed running. `context` picks what travels: `handoff-summary` (default; status plus the previous session id and a `transcript_read` pointer), `harness-compact` (native `/compact`, then the model switch) or `none` (model switch in place, no new session). Model policy and auth-profile allow-lists are enforced with an explicit `model_refused`.
  - New MCP tool `session_command_self`: queues a harness slash-command (`/compact`, `/clear`, `/model x`, ...) on the caller's own prompt queue, run when its current turn ends. Gated by an allow-list in the adapter manifest (`capabilities.selfCommands`, config `acpAgents.*.self_commands`; only the confirmed `compact`/`compress`/`model` are declared) and by the commands the harness advertises; `compactRequiresOperator` still applies.

- 069a055: Slim `session_handoff`: no `full-resume` mode, the new-session case reuses `session_continue_fresh`'s path, and every continuation prompt now points at `transcript_read` for the previous session. `harness-compact` is source-less for an operator call (honours `compactRequiresOperator`) and refuses when the harness doesn't advertise the compact command; a self-handoff reports `sourceClosePending`. Adapter manifests declare only the confirmed `selfCommands` (`compact`; hermes `compress`, `model`).
- Updated dependencies [ed6759b]
- Updated dependencies [9c1faeb]
- Updated dependencies [98a217c]
- Updated dependencies [fdb4d55]
- Updated dependencies [8fe3dd3]
- Updated dependencies [0cf4ee3]
- Updated dependencies [5b792bc]
- Updated dependencies [d1b33fa]
  - @agentproto/model-catalog@0.16.0
  - @agentproto/harness@4.1.0
  - @agentproto/provider-presets@0.7.2

## 2.8.1

### Patch Changes

- Updated dependencies [b24f77a]
- Updated dependencies [97f8867]
  - @agentproto/model-catalog@0.15.3

## 2.8.0

### Minor Changes

- 2e8f699: Add a `mcp_timeout` option (positive integer, milliseconds) that sets `MCP_TIMEOUT` in the claude process env, raising the MCP server startup connection timeout for slow cold-starting stdio servers.

### Patch Changes

- b490b1a: Bump the pinned `@agentclientprotocol/claude-agent-acp` wrapper from 0.81.2 to 0.106.0 so the claude-code adapter can spawn claude-fable-5-2 (needs Claude Code 2.1.290+; 0.81.2 bundled 2.1.280).
- Updated dependencies [5600477]
- Updated dependencies [c6d6c8f]
- Updated dependencies [f001d73]
  - @agentproto/model-catalog@0.15.2
  - @agentproto/harness@4.0.0

## 2.7.2

### Patch Changes

- Updated dependencies [1c3c800]
- Updated dependencies [ae6751d]
  - @agentproto/model-catalog@0.15.1
  - @agentproto/harness@3.1.0

## 2.7.1

### Patch Changes

- Updated dependencies [2d5f4b9]
- Updated dependencies [1b66f60]
- Updated dependencies [7f8bf00]
- Updated dependencies [1b66f60]
  - @agentproto/model-catalog@0.15.0
  - @agentproto/harness@3.0.1

## 2.7.0

### Minor Changes

- c350f3a: AIP-72 section 9 native-dir projection and native-dir-diff capture for claude-code. `@agentproto/harness` adds `native-memory.ts` (`projectNativeMemory`, `diffNativeMemory`, `nativeToMemoryV1`, `nativeMemoryProposals`, `nativeMemoryUnavailable` and the snapshot helpers) and a `memoryProjection` start option: the claude-code driver pins `autoMemoryDirectory: <configDir>/memory` in the isolated `settings.json`, writes one `agentproto_<slug>.md` topic file per in-force item plus a bounded fenced block at the top of `MEMORY.md`, and persists a `{file: sha}` snapshot in the config dir. When auto memory is off (`CLAUDE_CODE_DISABLE_AUTO_MEMORY`, a repo `autoMemoryEnabled: false`) or the repo pins its own `autoMemoryDirectory`, it projects nothing and appends the digest to the system prompt instead. `@agentproto/runtime` routes a `native-dir` adapter's digest selection into that option and, at each turn end and session exit, diffs the dir and writes new or changed native files to the agent's store as proposals, never commits, once per content. `@agentproto/adapter-claude-code` declares `capabilities.memory { inject: "native-dir", capture: "native-dir-diff" }`. `@agentproto/cli` forwards the projection and the adapter's `capabilities.memory.capture`.
- c350f3a: AIP-72 section 9 native-dir projection and native-dir-diff capture for claude-code. `@agentproto/harness` adds `native-memory.ts` (project/normalize/diff/snapshot helpers) and a `memoryProjection` start option that pins `autoMemoryDirectory` inside the session config dir, writes one `agentproto_<slug>.md` per in-force item plus a bounded `MEMORY.md` index block, and falls back to the system-prompt digest when auto memory is off or the repo pins its own dir. `@agentproto/runtime` routes a `native-dir` adapter's selection into that option, splits `selectMemoryItems`/`renderMemoryDigest` out of the digest builder, and diffs the projected dir at turn end and exit to write new or changed native files as proposals (never commits, once per content). `@agentproto/adapter-claude-code` declares `capabilities.memory { inject: "native-dir", capture: "native-dir-diff" }`. `@agentproto/cli` forwards the projection and the adapter's capture capability. `@agentproto/memory` documents the native memory behavior.

### Patch Changes

- c53688d: Remove the `defineAgentCli` export from `@agentproto/harness` (it aliased `defineHarness`; use `defineHarness`) and the `defineAgencyV2` export from `@agentproto/agency` (it aliased `defineAgency`; use `defineAgency`). The nine deprecated re-export shim packages are deleted from the repo; use their replacements (`provider-kit`, `agency`, `app`, `doctype`, `harness`, `inference-endpoint`, `bridge`, `pairing`, `processor`). The in-repo adapters and the CLI now call `defineHarness`; no behaviour change.
- Updated dependencies [68c476e]
- Updated dependencies [da71f8c]
- Updated dependencies [0e0fd10]
- Updated dependencies [18584b5]
- Updated dependencies [c350f3a]
- Updated dependencies [c53688d]
- Updated dependencies [f1dab61]
- Updated dependencies [dd134f4]
- Updated dependencies [18584b5]
- Updated dependencies [c350f3a]
- Updated dependencies [30961a9]
- Updated dependencies [dd134f4]
- Updated dependencies [30961a9]
  - @agentproto/harness@3.0.0
  - @agentproto/model-catalog@0.14.1

## 2.6.0

### Minor Changes

- 0fcc582: Declare the native hook capabilities of the Codex and Claude Code harnesses under `capabilities.hooks`.

### Patch Changes

- 7a90c4b: AIP-45 step 2 of 2: the runner formerly published as `@agentproto/driver-agent-cli` now ships as `@agentproto/harness` (on npm since 2.15.0). It gains `defineHarness`, an alias of `defineAgentCli` registered as the AIP-70 `harness/v1` entry, and `SPEC_NAME` is `harness/v1`.

  Users of the old session presets move to `@agentproto/session-presets`; users of `@agentproto/driver-agent-cli` move to `@agentproto/harness` (same API, `defineHarness` added). `@agentproto/driver-agent-cli` stays published as a deprecated shim that re-exports the harness package unchanged, so existing installs keep working.

  The switched dependents only rename their dependency and import specifiers, hence the patch bumps.

- Updated dependencies [7a90c4b]
- Updated dependencies [d3ce829]
- Updated dependencies [8d8c10c]
- Updated dependencies [8d53429]
- Updated dependencies [84ac51b]
- Updated dependencies [8d53429]
- Updated dependencies [d3ce829]
  - @agentproto/harness@2.16.0
  - @agentproto/model-catalog@0.14.0
  - @agentproto/provider-presets@0.7.2

## 2.5.15

### Patch Changes

- Updated dependencies [9bf6d95]
- Updated dependencies [e613028]
- Updated dependencies [e613028]
- Updated dependencies [9bf6d95]
- Updated dependencies [c14b061]
  - @agentproto/model-catalog@0.13.2
  - @agentproto/driver-agent-cli@2.15.0

## 2.5.14

### Patch Changes

- Updated dependencies [b2593c3]
  - @agentproto/driver-agent-cli@2.14.0

## 2.5.13

### Patch Changes

- Updated dependencies [bec9df2]
  - @agentproto/model-catalog@0.13.1
  - @agentproto/driver-agent-cli@2.13.3

## 2.5.12

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [a6f7c8b]
- Updated dependencies [7ed9762]
- Updated dependencies [a6f7c8b]
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/model-catalog@0.13.0
  - @agentproto/driver-agent-cli@2.13.2
  - @agentproto/provider-presets@0.7.1

## 2.5.11

### Patch Changes

- Updated dependencies [28a2949]
  - @agentproto/model-catalog@0.12.7

## 2.5.10

### Patch Changes

- Updated dependencies [989828b]
- Updated dependencies [a21b38b]
- Updated dependencies [6796022]
- Updated dependencies [c6ac536]
  - @agentproto/model-catalog@0.12.6
  - @agentproto/driver-agent-cli@2.13.1

## 2.5.9

### Patch Changes

- c1e3dfd: Harness-neutral system-prompt channel for AIP-42 AGENT.md projection. An adapter whose manifest declares `systemPrompt` now receives the projected AGENT.md text through that channel instead of as a first-prompt prefix, and no `session:harness-warning` is raised for it. Three `via` channels: `acp-meta` (claude-code — ACP `_meta.systemPrompt.append` on `session/new` and `session/load`), `inline-config` (opencode `instructions` file path and codex `developer_instructions`, layered into the CLI's inline JSON config env var) and `argv` (pi's `--append-system-prompt`, on every spawn including resume). Every other adapter keeps today's prefix + warning behaviour, and a sandbox spawn still warns — the box owns its own adapter configuration.
- Updated dependencies [24f1cf5]
- Updated dependencies [5d2f4b3]
- Updated dependencies [e1a291b]
- Updated dependencies [c1e3dfd]
  - @agentproto/driver-agent-cli@2.13.0

## 2.5.8

### Patch Changes

- 245ece0: Skill imports: a per-session skill registry + delivery, mirroring the MCP-import model.

  - `@agentproto/runtime` gains `skill-imports.ts` (`~/.agentproto/imported-skills.json`; import COPIES a `SKILL.md` folder into `~/.agentproto/skills/<id>/` with a content sha, snapshot-not-symlink), the `skill_import` / `skill_imported_list` / `skill_imported_remove` / `skill_resync` MCP tools, and spawn-time resolution (`resolveSessionSkills`) that turns the resolved `skills` list into concrete `sessionSkills` entries — non-imported ids warn (never throw) and stay in the adapter-facing list unchanged.
  - `@agentproto/driver-agent-cli` gains `AgentCliStartOptions.sessionSkills` and the adapter-manifest `metadata.sessionSkills` field (`{ dir, env? }`); before the child starts it copies each resolved skill into `<session configDir>/<dir>/<alias>/`, wiping stale entries first.
  - `@agentproto/adapter-claude-code` delivers into `$CLAUDE_CONFIG_DIR/skills/` (no env needed). `@agentproto/adapter-opencode` delivers into `<configDir>/skills/` and points `OPENCODE_CONFIG_DIR` at it — the only route that survives `lean` mode's `OPENCODE_DISABLE_EXTERNAL_SKILLS=1`, which gates opencode's auto-discovery but not its config-dir skill scan.
  - `@agentproto/cli` (`serve`) forwards `sessionSkills` to the driver and reports `deliversSessionSkills` from the adapter manifest's `metadata.sessionSkills`, so the daemon's adapter resolver no longer drops per-session skill delivery.

- Updated dependencies [245ece0]
  - @agentproto/driver-agent-cli@2.12.0

## 2.5.7

### Patch Changes

- Updated dependencies [7609bc1]
  - @agentproto/model-catalog@0.12.5

## 2.5.6

### Patch Changes

- Updated dependencies [0c2ea34]
- Updated dependencies [7eea847]
  - @agentproto/model-catalog@0.12.4
  - @agentproto/driver-agent-cli@2.11.0

## 2.5.5

### Patch Changes

- Updated dependencies [5c1b40d]
- Updated dependencies [120cbbc]
- Updated dependencies [00fed67]
- Updated dependencies [c982376]
- Updated dependencies [00fed67]
  - @agentproto/model-catalog@0.12.3
  - @agentproto/driver-agent-cli@2.10.0

## 2.5.4

### Patch Changes

- Updated dependencies [66a2708]
  - @agentproto/model-catalog@0.12.2

## 2.5.3

### Patch Changes

- Updated dependencies [e927cb2]
- Updated dependencies [4c9745d]
- Updated dependencies [91630ea]
  - @agentproto/model-catalog@0.12.1
  - @agentproto/driver-agent-cli@2.9.0

## 2.5.2

### Patch Changes

- Updated dependencies [796e0f3]
- Updated dependencies [a5050a6]
- Updated dependencies [3e46f5a]
- Updated dependencies [7c06811]
  - @agentproto/model-catalog@0.12.0

## 2.5.1

### Patch Changes

- Updated dependencies [5f4f30d]
  - @agentproto/model-catalog@0.11.4

## 2.5.0

### Minor Changes

- f4ac811: The daemon's default self-mount `deferredTools` now depends on the harness: an adapter declaring the new manifest capability `nativeToolSearch` (claude-code, which defers MCP tools behind its own `ToolSearch`) gets the eager `/mcp` surface instead of a second deferral layer. Precedence: `agent_start.deferredTools` > `?deferred=` > native tool search ⇒ eager > role default > `defaults.mcp.deferredTools`. No tool is removed.

### Patch Changes

- Updated dependencies [f4ac811]
- Updated dependencies [58d5a41]
  - @agentproto/driver-agent-cli@2.8.0

## 2.4.9

### Patch Changes

- @agentproto/driver-agent-cli@2.7.1

## 2.4.8

### Patch Changes

- Updated dependencies [a878968]
  - @agentproto/driver-agent-cli@2.7.0

## 2.4.7

### Patch Changes

- Updated dependencies [85051ab]
  - @agentproto/driver-agent-cli@2.6.4

## 2.4.6

### Patch Changes

- @agentproto/driver-agent-cli@2.6.3

## 2.4.5

### Patch Changes

- Updated dependencies [6bace2a]
  - @agentproto/driver-agent-cli@2.6.2

## 2.4.4

### Patch Changes

- Updated dependencies [3d9626a]
  - @agentproto/driver-agent-cli@2.6.1

## 2.4.3

### Patch Changes

- Updated dependencies [6a1bedc]
  - @agentproto/driver-agent-cli@2.6.0

## 2.4.2

### Patch Changes

- Updated dependencies [d2df24b]
  - @agentproto/model-catalog@0.11.3

## 2.4.1

### Patch Changes

- d4ac86e: Tests: drop retired OpenCode Go model-id pins; the derived-menu equality already covers the roster.
- d4ac86e: Sync generated catalog data from the pinned provider sources: refreshed pricing (moonshot kimi-k2.6, minimax M2.7, deepseek/openrouter rows), removed delisted models (zai-org GLM-4.5/4.6-FP8/5.1-FP8, several opencode-go routes, baseten provider rows), and updated catalog-sync snapshot fixtures. Also replaces retired-id test pins (opencode-go `minimax-m2.5`/`omen-alpha`) with structural bounds in the claude-code, claude-sdk, and runtime model suites.
- Updated dependencies [d4ac86e]
- Updated dependencies [d000369]
- Updated dependencies [d4ac86e]
  - @agentproto/model-catalog@0.11.2

## 2.4.0

### Minor Changes

- 37ca1e3: Add cache/reasoning token detail and session_usage subtree rollup

### Patch Changes

- Updated dependencies [fa1bfdd]
- Updated dependencies [68ffab8]
- Updated dependencies [b297612]
- Updated dependencies [9a5730d]
  - @agentproto/model-catalog@0.11.1
  - @agentproto/driver-agent-cli@2.5.1

## 2.3.0

### Minor Changes

- bdb5830: repo-maintenance: missing-verdict retry ladder (same-session nudge + large-model retry) via the new read-only `branch_gc_verdict_get` tool (`BranchGcVerdictReader` port); fixed the maintain report's worktree classification counts; `tool_search` option for the claude-code adapter, auto-disabled for allowlisted agent steps; `{{index}}` support in agent-step `sessionRef` for fan-out session reuse; step session descriptors now echo the pinned model/effort.

### Patch Changes

- 8835dc3: Bump pinned ACP wrapper `@agentclientprotocol/claude-agent-acp` to 0.81.2 and `@anthropic-ai/claude-agent-sdk` to ^0.3.282 so `claude-opus-5-5` can spawn (requires Claude Code >= 2.1.280); sync `CLAUDE-CODE.md` manifest with the new pin.
- 24467af: Deferred/lazy MCP tool loading: add per-mount `?deferred=1|0` query override, per-spawn/role `deferredTools` (executor defaults ON), and daemon-wide `defaults.mcp.deferredTools` config; extend the claude-code `lean` mode with native `ENABLE_TOOL_SEARCH`.
- Updated dependencies [ab7970c]
- Updated dependencies [0179144]
- Updated dependencies [65777ee]
- Updated dependencies [8c74864]
- Updated dependencies [dc87d79]
- Updated dependencies [583ee19]
- Updated dependencies [c9e8318]
  - @agentproto/model-catalog@0.11.0
  - @agentproto/driver-agent-cli@2.5.0

## 2.2.3

### Patch Changes

- Updated dependencies [c5b9e2b]
  - @agentproto/model-catalog@0.10.3

## 2.2.2

### Patch Changes

- Updated dependencies [2aadecc]
- Updated dependencies [cbb8743]
  - @agentproto/model-catalog@0.10.2

## 2.2.1

### Patch Changes

- Updated dependencies [5aad102]
- Updated dependencies [e3054e1]
  - @agentproto/model-catalog@0.10.1

## 2.2.0

### Minor Changes

- ea6757f: Add OpenCode's two hosted endpoints as first-class billing providers: `opencode-go` (OpenCode Go, the flat subscription, 36 models) and `opencode` (OpenCode Zen, pay-as-you-go, 102 models). Two new catalog-sync generators (`llm:opencode-go`, `llm:opencode-zen`) source both from models.dev and emit `OPENCODE_GO_ROUTES` / `OPENCODE_ZEN_ROUTES`, each with a pruned per-provider snapshot rather than the 4.6 MB whole-ecosystem payload. Prices are used verbatim (models.dev already publishes USD per 1M tokens); zero-priced `-free` variants are kept, and cache multipliers are omitted where the base input price is 0.

  Route tables are keyed `<provider>/<bare-id>` (`opencode-go/glm-5.3`) — opencode's own config spelling, and the same string the runtime derives the billing endpoint from — so `resolveLlmModelRoute` resolves the OpenCode branch ahead of the direct-vendor branch. Neither table is spread into `LLM_PRICING_CATALOG`, so a bare `claude-sonnet-5` keeps meaning direct Anthropic rather than Zen pricing.

  Two Anthropic gateway presets (`opencode-go`, `opencode`) put each endpoint's Anthropic-surface models behind claude-code / claude-sdk — Zen's subset is the whole Claude family. Preset ids deliberately match the catalog route ids, since `resolveAuthSpec` resolves a spawn's base URL by route id. The opencode adapter now offers both endpoints in full in its generated model menu.

  Fixes two spillovers found along the way: `serviceableModelRoutes` no longer reports a spurious direct-vendor route for a self-routed id (`opencode/claude-sonnet-4-6` had picked up `anthropic` via `resolvePricing`'s substring fallback, loosening the money-safety guard and mis-routing the Configuration Lab), and `injectProviderKeysIntoEnv` now visits providers in sorted order so two providers sharing one env name (both OpenCode endpoints read `OPENCODE_API_KEY`) resolve deterministically instead of by `providers.json` write order.

### Patch Changes

- 4ade388: Refresh ledger and provider snapshots from pinned sources (opencode-go/zen, openrouter sync). Relax exact roster pins in the claude-code curated-models, claude-sdk gateway-modes, and opencode endpoint-menu tests to membership/bounds checks so catalog-synced roster growth doesn't redden the weekly sync.
- 6ea5679: Relax curated-models / gateway-modes / endpoint-menu test assertions from exact literal id lists and pinned counts to membership and bounds checks, keeping the catalog-derived equality assertions as the exact-shape guard (de-flakes weekly catalog syncs, cf. #1324/#1328/#1309/#1331).
- Updated dependencies [9c31c86]
- Updated dependencies [4ade388]
- Updated dependencies [f89414a]
- Updated dependencies [ea6757f]
- Updated dependencies [c27f0b8]
- Updated dependencies [9c31c86]
  - @agentproto/model-catalog@0.10.0
  - @agentproto/provider-presets@0.7.0
  - @agentproto/driver-agent-cli@2.4.4

## 2.1.14

### Patch Changes

- @agentproto/driver-agent-cli@2.4.3

## 2.1.13

### Patch Changes

- 8eb0eb4: Bump pinned ACP wrapper CLI `@agentclientprotocol/claude-agent-acp` from 0.67.0 to 0.75.1.

  ***

  "@agentproto/adapter-codex": patch
  ---

  Bump pinned ACP wrapper CLI `@agentclientprotocol/codex-acp` from 1.1.14 to 1.10.0.

- 44eb515: Replace registry-query version checks (`npm view`) with local presence probes (`npm ls -g` / binary `--version`) so `install` no longer reports "already installed" on machines with nothing installed.
- 66e636b: Fix `version_check` to probe local presence (`npm ls -g` / binary `--version`) instead of the npm registry, so `install` no longer reports "already installed" on machines with nothing installed; add read-only freshness tooling: `agentproto adapters outdated` and `agentproto --version --check-updates` (new exported `registry/freshness` module).

## 2.1.12

### Patch Changes

- Updated dependencies [bb3342f]
  - @agentproto/model-catalog@0.9.4

## 2.1.11

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [b70149b]
- Updated dependencies [2f37e7b]
  - @agentproto/model-catalog@0.9.3
  - @agentproto/driver-agent-cli@2.4.2
  - @agentproto/provider-presets@0.6.2

## 2.1.10

### Patch Changes

- Updated dependencies [692d659]
- Updated dependencies [6bfb633]
  - @agentproto/model-catalog@0.9.2
  - @agentproto/driver-agent-cli@2.4.1
  - @agentproto/provider-presets@0.6.1

## 2.1.9

### Patch Changes

- Updated dependencies [139c198]
  - @agentproto/model-catalog@0.9.1

## 2.1.8

### Patch Changes

- 001a2a0: Refactor model catalog to derive existence from live-synced sources, not hand-typed pricing rows.

  **Model existence inversion**: `LlmModelId` union now derives from `CONTEXT_WINDOWS` + `OPENROUTER_ROUTES` keys, with pricing overlaid on top. Hand-written pricing is now bounded to the `PRICING_OVERRIDES` map (rare edge cases only).

  **Native model lists**: Both Anthropic adapters now use `listNativeModelIds("anthropic")` with an empty denylist, eliminating the hand-maintained list. Google native ids extracted to `google-native-model-ids.mjs` for reuse across sync scripts.

  **Sync scripts**: Added generators for Anthropic, xAI, Google, OpenAI, MiniMax. Fallback strategy: Anthropic uses `CONTEXT_WINDOWS` when API key unavailable.

  **Pricing optionality**: `ResolvedModel.pricing?: LLMPricing` signals "known but unpriced" models. Consumers updated (enrichment, registry, cost dispatcher).

  **Data quality**: Generated prices replace stale hand-typed entries. No pricing regressions; Anthropic, Mistral, Moonshot, Groq all carry live sync-derived values or documented placeholders.

- Updated dependencies [4b924c9]
- Updated dependencies [008a483]
- Updated dependencies [3496977]
- Updated dependencies [008a483]
- Updated dependencies [dfda0b1]
- Updated dependencies [f0c51a7]
- Updated dependencies [12bb9e8]
- Updated dependencies [001a2a0]
- Updated dependencies [5dcc733]
  - @agentproto/model-catalog@0.9.0
  - @agentproto/driver-agent-cli@2.4.0

## 2.1.7

### Patch Changes

- Updated dependencies [76f2c78]
- Updated dependencies [64088e0]
- Updated dependencies [e3ad769]
  - @agentproto/driver-agent-cli@2.3.1

## 2.1.6

### Patch Changes

- 9473480: Bump @agentclientprotocol/claude-agent-acp from 0.59.0 to 0.67.0 to track Claude Code 2.1.x. Includes fixes for denied-tool resolution and ExitPlanMode single-tool representation, improving plan-mode rendering reliability. Changes are backward compatible; new session capabilities (fork/list/resume/delete) are additive.
- Updated dependencies [132ffe5]
  - @agentproto/provider-presets@0.6.1

## 2.1.5

### Patch Changes

- Updated dependencies [27a22ca]
- Updated dependencies [0bdd564]
- Updated dependencies [ce7cbb7]
- Updated dependencies [cbe11c2]
  - @agentproto/driver-agent-cli@2.3.0
  - @agentproto/provider-presets@0.6.0

## 2.1.4

### Patch Changes

- Updated dependencies [bf3407e]
- Updated dependencies [82ca9e6]
  - @agentproto/driver-agent-cli@2.2.2

## 2.1.3

### Patch Changes

- Updated dependencies [08bcd4a]
  - @agentproto/driver-agent-cli@2.2.1

## 2.1.2

### Patch Changes

- Updated dependencies [3e187e5]
- Updated dependencies [492240c]
  - @agentproto/driver-agent-cli@2.2.0

## 2.1.1

### Patch Changes

- e7ab81a: Expose Kimi K3 model across adapters and llm-endpoint library. Adds direct moonshot routes and llm-endpoint proxy variants for unified model routing.
- Updated dependencies [832870d]
  - @agentproto/provider-presets@0.5.1

## 2.1.0

### Minor Changes

- 831d4f5: Implement route-selection axis for AIP-45 launch-menu drill-down (WP1): add declarative `routeSelection` field to adapter manifests (distinguishes "free" vs. "derived-from-model"), project it through resolve/runtime layers, enrich catalog with per-route `multiModel` flags and flat routes index for tier-pinning logic.

### Patch Changes

- a88a78b: Fix model routing for multi-vendor gateways (OpenRouter/Requesty) by introducing route-identity suffixes. Add bare-product curation tolerance for existing allowlists on direct routes. Export a new `@agentproto/runtime/catalog-models` subpath for the vscode picker's unroutable-model warning.
- 0f10338: Add built-in custom route for local llm-endpoint Anthropic-compatible proxy. The runtime now registers the llm-endpoint route at daemon boot, allowing curated model references (e.g., moonshot/kimi-k2.7-code@llm-endpoint) to transparently route through the local proxy. Configuration is derived from the gateway preset to ensure single source of truth.
- 42f1217: Fix routing and credential injection for gateway-routed adapters (D1-D5)
  - D1: Base URL injection gate — skip gateway baseUrl for derived-from-model adapters (hermes); fail loud when adapter can neither accept baseUrl nor derive its route
  - D2: Wire model form — generalized stripFixedNativeVendor for fixed-provider adapters (codex/openai, codex/gpt-5 not openai/gpt-5)
  - D3: Model-derived provider precedence — adapter-declared modelProviders wins over global catalog routing (pi bills kimi via moonshot, not openrouter)
  - D4: Gateway credential injection — resolveAuthSpec honors adapter-declared gatewayAuth.setEnv instead of preset keyEnv (claude-sdk reads ANTHROPIC_AUTH_TOKEN, not OPENROUTER_API_KEY)
  - D5: LLM endpoint adoption — status report never contradicts (running:false, healthy:true); adopt external healthy endpoints as owner:external with probed model list

  New exports: LlmEndpointStatusReport, stripFixedNativeVendor, routeSelection in AgentAdapterResolver.

- 4542ca3: Curate OpenAI gpt-5.6 series (luna, sol) into claude-code and claude-sdk with `@openrouter` suffix, allowing Anthropic-native adapters to spawn these models via OpenRouter gateway. Refine auth-engagement logic to detect resolver-coupled gateway routes via `baseUrl` field in `ResolvedAuthSpec`, ensuring credentials are injected for runtime-resolved routes while protecting against native-credential leaks on manually-configured base_urls. Add comprehensive P0 test validating credential injection, base_url preservation, and scrubbing of conflicting provider vars.
- 4832ced: Terminal restart fidelity: route-aware launch config, native terminal resume capability, and resume honesty.
  - Extracts `buildRouteAwareLaunchConfig` so fresh spawn and restart inject `base_url` identically; derived-from-model adapters (e.g. hermes) no longer receive an unsupported `options.base_url`.
  - Adds `capabilities.nativeTerminalResume` to the agent-cli manifest schema and stamps it on session descriptors; `pty-native` restart is now an explicit capability, not implied by ACP resumability.
  - Preserves auth profile, route, model, posture, effort, and effective environment across restarts; wire model strips catalog `@route` suffixes and fixed-provider native vendor prefixes.
  - Resume-honesty fix: adapters declaring `resumable: false` degrade to a flagged fresh spawn instead of a phantom ACP resume.

- Updated dependencies [c736c02]
- Updated dependencies [8367648]
- Updated dependencies [93e6309]
- Updated dependencies [c506d87]
- Updated dependencies [392021a]
- Updated dependencies [3865de6]
- Updated dependencies [5643cb6]
- Updated dependencies [f1484a4]
- Updated dependencies [42f1217]
- Updated dependencies [4542ca3]
- Updated dependencies [c064bc7]
- Updated dependencies [68ef7fb]
- Updated dependencies [4832ced]
  - @agentproto/provider-presets@0.5.0
  - @agentproto/driver-agent-cli@2.1.0

## 2.0.1

### Patch Changes

- Updated dependencies [cc00682]
  - @agentproto/driver-agent-cli@2.0.1

## 2.0.0

### Major Changes

- 92c1c51: Narrow AgentCliMode.kind to "context"; drop posture/route modes from claude-code, codex, opencode

### Patch Changes

- 5c99163: Sync docs (README/manifests) with already-shipped requesty preset, catalog-sync, and permissions watch
- b16bb83: Add SessionConfig axes type + decomposeMode/composeMode shim (SPEC §3.1)
- Updated dependencies [5c99163]
- Updated dependencies [1411e36]
- Updated dependencies [b16bb83]
- Updated dependencies [a021138]
- Updated dependencies [9fab1ad]
- Updated dependencies [92c1c51]
- Updated dependencies [48c55d5]
  - @agentproto/provider-presets@0.4.1
  - @agentproto/driver-agent-cli@2.0.0

## 1.1.0

### Minor Changes

- 9c2cec0: Add Requesty gateway preset and fix openrouter's double-/v1 base URL bug

### Patch Changes

- cae6a45: Pin @agentclientprotocol/claude-agent-acp spawn to 0.59.0 for reproducibility
- Updated dependencies [dd3386d]
- Updated dependencies [9c2cec0]
- Updated dependencies [2f8ba2d]
- Updated dependencies [68d3093]
  - @agentproto/driver-agent-cli@1.2.0
  - @agentproto/provider-presets@0.4.0

## 1.0.1

### Patch Changes

- 9cec8c5: Add structured models.allowed entries to fix gateway model mode binding in VS Code picker
- Updated dependencies [9cec8c5]
- Updated dependencies [8d73291]
  - @agentproto/driver-agent-cli@1.1.0

## 1.0.0

### Major Changes

- c036f59: Explicit credential selection + verifiable auth mode for claude-code spawns

### Minor Changes

- 386a573: Add deterministic auth spawn mode (subscription vs api-key) for claude-code
- d425044: Add catalog-sourced billing-credential resolver for all adapters

### Patch Changes

- 1bdc055: Add xAI provider support and session options passthrough (base-url/auth-token/options-json)
- 7b53b8c: Relicense all packages from MIT to Apache-2.0
- 76747fc: fix(claude-code): subscription auth injects CLAUDE_CODE_OAUTH_TOKEN, not ANTHROPIC_AUTH_TOKEN
- Updated dependencies [1b282ab]
- Updated dependencies [1bdc055]
- Updated dependencies [7b53b8c]
- Updated dependencies [049c2fe]
- Updated dependencies [0ea6fc1]
- Updated dependencies [386a573]
- Updated dependencies [c036f59]
- Updated dependencies [76747fc]
- Updated dependencies [d425044]
- Updated dependencies [2d94149]
- Updated dependencies [c430b9f]
- Updated dependencies [94a7e90]
  - @agentproto/provider-presets@0.3.0
  - @agentproto/driver-agent-cli@1.0.0

## 0.2.0

### Minor Changes

- 6b8b023: Add bin_args_prepend, plumb options map, and declare lean modes on agent-CLI adapters
- abb49cf: add DeepSeek gateway preset to provider-presets and adapters
- 2adc163: add shared Anthropic gateway presets and claude-code gateway modes

### Patch Changes

- 6a5c41c: Make model set_config_option non-fatal; fix claude-code stale model list
- 0ba77de: Add --pack fan-out install for skill CLI
- 34cfcb5: Document DeepSeek gateway mode across claude-code/claude-sdk adapters
- Updated dependencies [6b8b023]
- Updated dependencies [7142f1c]
- Updated dependencies [6f867e1]
- Updated dependencies [6c83622]
- Updated dependencies [3a76562]
- Updated dependencies [b65ca15]
- Updated dependencies [a28bebc]
- Updated dependencies [7f8b45a]
- Updated dependencies [abb49cf]
- Updated dependencies [34cfcb5]
- Updated dependencies [2adc163]
  - @agentproto/driver-agent-cli@0.4.0
  - @agentproto/provider-presets@0.2.0

## 0.1.1

### Patch Changes

- 16d52cd: Add WorkflowRunner primitive, deferred tool gateway, structured awaiting-input, and agent_start mode wiring
- 1bf295b: Fix claude-code plan/accept-edits/bypass-permissions modes via CLAUDE_CONFIG_DIR override
- Updated dependencies [06132bc]
- Updated dependencies [2d1434a]
- Updated dependencies [1bf295b]
- Updated dependencies [83aa850]
- Updated dependencies [872226b]
- Updated dependencies [78d09e6]
- Updated dependencies [559cff3]
- Updated dependencies [06132bc]
- Updated dependencies [c2b6779]
- Updated dependencies [e27fc94]
- Updated dependencies [837967a]
  - @agentproto/driver-agent-cli@0.3.0

## 0.1.0

### Minor Changes

- 6587000: Honor model and add effort to start_agent_session for claude-code adapter

### Patch Changes

- Updated dependencies [04c9a5a]
- Updated dependencies [adf4583]
- Updated dependencies [c6a90e2]
- Updated dependencies [7542339]
- Updated dependencies [5c2063e]
- Updated dependencies [0022b2a]
- Updated dependencies [6587000]
- Updated dependencies [04c9a5a]
  - @agentproto/driver-agent-cli@0.2.0
