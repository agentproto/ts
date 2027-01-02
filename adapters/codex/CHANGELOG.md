# @agentproto/adapter-codex

## 2.3.3

### Patch Changes

- 4f277bd: Handoff drops MCP servers the target harness cannot carry.

  - Declare supported MCP transports in harness capabilities (`mcpTransports`); `codex` declares `stdio` and `http` (no `sse`).
  - Before handoff, filter mounted and carried native MCP servers whose transport the target harness does not support, list them as warnings, and refuse only when `strictMcp` is requested.
  - Expose `--strict-mcp` on `agentproto sessions handoff`.

- bd01e13: Adapter `version_check` probes now fall back to the system npm prefix (`/usr`) when the package is not found in the user's default global prefix, so a globally installed harness is still found when the sandbox image gives the unprivileged user a different writable npm prefix.
- e22e165: Keep sandboxed sessions off the macOS Chrome app. The daemon's Seatbelt profile now refuses to exec the Chrome app bundles (Google Chrome and its channels, Chrome for Testing, Chromium) with "Operation not permitted" instead of letting them abort in `_RegisterApplication` and pop a crash dialog. Adapters that confine their own commands (`ownSandbox`, set for codex) now also get the headless-shell env vars and a short instruction naming the binary to use (run outside the sandbox, since codex's own profile kills even the headless shell), and a warning is logged when no `chrome-headless-shell` is installed.

  A confined headless-browser session on macOS now mounts `chrome-headless-shell` instead of system Chrome, which the profile refuses.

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

## 2.3.2

### Patch Changes

- Updated dependencies [86a79f0]
- Updated dependencies [0299a1a]
  - @agentproto/harness@4.9.0

## 2.3.1

### Patch Changes

- Updated dependencies [85b48b6]
- Updated dependencies [fae136d]
- Updated dependencies [d900260]
- Updated dependencies [632c447]
- Updated dependencies [16ee026]
  - @agentproto/harness@4.8.0

## 2.3.0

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

## 2.2.11

### Patch Changes

- 01d9736: Bump adapter npm pins to the latest minor/patch (smoke tested on the update PR).
- c3568c0: Bump adapter npm pins to the latest minor/patch (smoke tested on the update PR).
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

## 2.2.10

### Patch Changes

- @agentproto/harness@4.5.6

## 2.2.9

### Patch Changes

- @agentproto/harness@4.5.5

## 2.2.8

### Patch Changes

- 9eca1a9: Bump adapter npm pins to the latest minor/patch (smoke tested on the update PR).
- Updated dependencies [44f0b6c]
- Updated dependencies [0a6d9f8]
- Updated dependencies [3de5698]
  - @agentproto/harness@4.5.4

## 2.2.7

### Patch Changes

- 5291832: Bump adapter npm pins to the latest minor/patch (smoke tested on the update PR).
- 0a91f28: Expose `gpt-6.3-astra` in the codex adapter's model menu.

## 2.2.6

### Patch Changes

- Updated dependencies [4200dbc]
- Updated dependencies [386d931]
  - @agentproto/harness@4.5.3

## 2.2.5

### Patch Changes

- 8cb97cc: Bump adapter npm pins to the latest minor/patch (smoke tested on the update PR).
- Updated dependencies [6feca8c]
  - @agentproto/harness@4.5.2

## 2.2.4

### Patch Changes

- Updated dependencies [5a4953d]
  - @agentproto/harness@4.5.1

## 2.2.3

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [d257ebc]
- Updated dependencies [0223ee2]
- Updated dependencies [e84f1d2]
- Updated dependencies [ba0bee4]
  - @agentproto/harness@4.5.0

## 2.2.2

### Patch Changes

- 1a3e72e: Bump adapter npm pins to the latest minor/patch (smoke tested on the update PR).
- 74b5f86: Run every harness adapter on the latest upstream release. claude-agent-acp 0.114.0, Copilot CLI 1.0.118, Gemini CLI 0.71.1 (spawned with `--acp`), pi 1.7.0, OpenClaw 2026.11.13, opencode 1.19.6 and mastracode 0.50.3 are now pinned (npx target or npm install) with a matching version_check guard; codex's exact guard is resynced to 2.12.1. In-process adapters move to @mastra/core 1.86.0 (memory 1.41.3, libsql 1.32.0, mastracode 0.50.3) and the ACP SDK 1.9 line. The Mastra event mapper (harness, mastra-controller, mastra-agent) now reads the id-addressed `message_update` deltas of @mastra/core 1.86 and mastracode 0.50, which streamed no text before; mastra-agent keys each controller session on the ACP session id, and mastra-controller no longer closes an aborted run as completed.
- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [74b5f86]
- Updated dependencies [d4fc593]
  - @agentproto/harness@4.4.2

## 2.2.1

### Patch Changes

- @agentproto/harness@4.4.1

## 2.2.0

### Minor Changes

- 724c77c: The codex adapter gets two options: `service_tier` (`fast` or `flex`) and `reasoning_effort` (`none` to `xhigh`). They set codex's own `service_tier` and `model_reasoning_effort` config keys through the wrapper's `CODEX_CONFIG`, and set nothing when omitted. `fast` is the lower-latency priority tier: on a decision benchmark it took 3.7 s per decision against 10.8 s on the default tier.

  The harness now deep-merges JSON-object env values when two options write the same env key (here `CODEX_CONFIG`), instead of the last option replacing the first.

### Patch Changes

- Updated dependencies [724c77c]
- Updated dependencies [ad0fe72]
  - @agentproto/harness@4.4.0

## 2.1.8

### Patch Changes

- Updated dependencies [f4a1f64]
  - @agentproto/harness@4.3.0

## 2.1.7

### Patch Changes

- 75e2644: Pin the codex-acp bridge to 2.12.0 and add the gpt-6.1 and gpt-6.2 model ids (sol, terra, astra, with their -pro variants) to the curated model menu.
- Updated dependencies [d33d2e4]
- Updated dependencies [468cbc4]
  - @agentproto/harness@4.2.0

## 2.1.6

### Patch Changes

- 9d74d76: Bump adapter npm pins to the latest minor/patch (smoke tested on the update PR).

## 2.1.5

### Patch Changes

- d1b33fa: A session can now change its own model or harness and run its own harness commands.

  - New MCP tool `session_handoff` (callable on the caller itself): hands the work to another model and/or harness. The successor takes the label, parent, children, follows and the declared succession (`succeeds`); the source is closed only after the successor is confirmed running. `context` picks what travels: `handoff-summary` (default; status plus the previous session id and a `transcript_read` pointer), `harness-compact` (native `/compact`, then the model switch) or `none` (model switch in place, no new session). Model policy and auth-profile allow-lists are enforced with an explicit `model_refused`.
  - New MCP tool `session_command_self`: queues a harness slash-command (`/compact`, `/clear`, `/model x`, ...) on the caller's own prompt queue, run when its current turn ends. Gated by an allow-list in the adapter manifest (`capabilities.selfCommands`, config `acpAgents.*.self_commands`; only the confirmed `compact`/`compress`/`model` are declared) and by the commands the harness advertises; `compactRequiresOperator` still applies.

- 069a055: Slim `session_handoff`: no `full-resume` mode, the new-session case reuses `session_continue_fresh`'s path, and every continuation prompt now points at `transcript_read` for the previous session. `harness-compact` is source-less for an operator call (honours `compactRequiresOperator`) and refuses when the harness doesn't advertise the compact command; a self-handoff reports `sourceClosePending`. Adapter manifests declare only the confirmed `selfCommands` (`compact`; hermes `compress`, `model`).
- Updated dependencies [5b792bc]
- Updated dependencies [d1b33fa]
  - @agentproto/harness@4.1.0

## 2.1.4

### Patch Changes

- Updated dependencies [c6d6c8f]
- Updated dependencies [f001d73]
  - @agentproto/harness@4.0.0

## 2.1.3

### Patch Changes

- ae6751d: Surface codex `request_user_input` as an AIP-45 structured question under permission hold. A new `permissionHoldConfig` manifest field lets an agent-cli definition deep-merge inline JSON config into its config env var only for a `permissionHold` session; adapter-codex uses it to enable codex's `default_mode_request_user_input` feature through `CODEX_CONFIG`, keeping `developer_instructions`. The ACP elicitation mapping now reads codex-acp's form shape: the question from `title`, the header from `description`, and the `<id>_note` property (`_meta.codex.role: "user_note"`) as the free-text companion instead of a separate field.
- Updated dependencies [ae6751d]
  - @agentproto/harness@3.1.0

## 2.1.2

### Patch Changes

- 6d47d90: Bump the pinned `@agentclientprotocol/codex-acp` wrapper from 1.13.1 to 2.5.0, which bundles `@openai/codex` ^0.165.0, and keep the adapter manifest, docs, and spawn/onboarding fixtures in sync. The `@agentproto/cli` update only refreshes the onboarding detection fixture to match the new wrapper pin.
  - @agentproto/harness@3.0.1

## 2.1.1

### Patch Changes

- c53688d: Remove the `defineAgentCli` export from `@agentproto/harness` (it aliased `defineHarness`; use `defineHarness`) and the `defineAgencyV2` export from `@agentproto/agency` (it aliased `defineAgency`; use `defineAgency`). The nine deprecated re-export shim packages are deleted from the repo; use their replacements (`provider-kit`, `agency`, `app`, `doctype`, `harness`, `inference-endpoint`, `bridge`, `pairing`, `processor`). The in-repo adapters and the CLI now call `defineHarness`; no behaviour change.
- 11b18bf: AIP-72 memory follow-ups. The spawn digest now follows section 9 resolution step 3: an adapter whose `capabilities.memory.inject` is `none`, or that declares no memory capability, gets no digest; only `system-prompt` (with a usable channel) and the `native-dir` fallback carry it. codex, hermes, opencode and pi, which have a system-prompt channel, now declare `memory: { inject: "system-prompt", capture: "none" }` so they keep the digest. `session_restart` now carries the spawn role (`meta.role`), so the memory commit gate gives the same answer before and after a restart. `@agentproto/memory` documents the unfilled `tags` default in `validateMemory` and scopes the `renderMemory` status-rewrite note to files it wrote.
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

## 2.1.0

### Minor Changes

- 0fcc582: Declare the native hook capabilities of the Codex and Claude Code harnesses under `capabilities.hooks`.

### Patch Changes

- 7a90c4b: AIP-45 step 2 of 2: the runner formerly published as `@agentproto/driver-agent-cli` now ships as `@agentproto/harness` (on npm since 2.15.0). It gains `defineHarness`, an alias of `defineAgentCli` registered as the AIP-70 `harness/v1` entry, and `SPEC_NAME` is `harness/v1`.

  Users of the old session presets move to `@agentproto/session-presets`; users of `@agentproto/driver-agent-cli` move to `@agentproto/harness` (same API, `defineHarness` added). `@agentproto/driver-agent-cli` stays published as a deprecated shim that re-exports the harness package unchanged, so existing installs keep working.

  The switched dependents only rename their dependency and import specifiers, hence the patch bumps.

- Updated dependencies [7a90c4b]
- Updated dependencies [8d8c10c]
- Updated dependencies [84ac51b]
  - @agentproto/harness@2.16.0

## 2.0.31

### Patch Changes

- Updated dependencies [c14b061]
  - @agentproto/driver-agent-cli@2.15.0

## 2.0.30

### Patch Changes

- Updated dependencies [b2593c3]
  - @agentproto/driver-agent-cli@2.14.0

## 2.0.29

### Patch Changes

- @agentproto/driver-agent-cli@2.13.3

## 2.0.28

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/driver-agent-cli@2.13.2

## 2.0.27

### Patch Changes

- Updated dependencies [a21b38b]
- Updated dependencies [6796022]
- Updated dependencies [c6ac536]
  - @agentproto/driver-agent-cli@2.13.1

## 2.0.26

### Patch Changes

- 24f1cf5: Codex and opencode logins are now file-based: the login JSON stored in the secrets store is copied into the box at boot and re-copied on restart, then refreshed in place with a throttle and a digest gate so an unchanged file is never re-uploaded, and the auth block carries a `loginFile` marker pointing at the copied file instead of embedding a token so no credential lands in the session record — when the secret is missing or unreadable the session degrades fail-loud with an error naming the missing key instead of silently starting an unauthenticated agent.
- c1e3dfd: Harness-neutral system-prompt channel for AIP-42 AGENT.md projection. An adapter whose manifest declares `systemPrompt` now receives the projected AGENT.md text through that channel instead of as a first-prompt prefix, and no `session:harness-warning` is raised for it. Three `via` channels: `acp-meta` (claude-code — ACP `_meta.systemPrompt.append` on `session/new` and `session/load`), `inline-config` (opencode `instructions` file path and codex `developer_instructions`, layered into the CLI's inline JSON config env var) and `argv` (pi's `--append-system-prompt`, on every spawn including resume). Every other adapter keeps today's prefix + warning behaviour, and a sandbox spawn still warns — the box owns its own adapter configuration.
- Updated dependencies [24f1cf5]
- Updated dependencies [5d2f4b3]
- Updated dependencies [e1a291b]
- Updated dependencies [c1e3dfd]
  - @agentproto/driver-agent-cli@2.13.0

## 2.0.25

### Patch Changes

- Updated dependencies [245ece0]
  - @agentproto/driver-agent-cli@2.12.0

## 2.0.24

### Patch Changes

- Updated dependencies [7eea847]
  - @agentproto/driver-agent-cli@2.11.0

## 2.0.23

### Patch Changes

- Updated dependencies [00fed67]
- Updated dependencies [c982376]
- Updated dependencies [00fed67]
  - @agentproto/driver-agent-cli@2.10.0

## 2.0.22

### Patch Changes

- 2eeeb57: Add tests covering codex's confined CODEX_HOME in parallel workflow branches.
- 4c9745d: Add optional `stateHome.seed` (name → content) to the agent-cli driver, written into the isolated per-session home on confined spawns. The codex adapter uses it to ship `project_root_markers = []`. Runtime change is test-only.
- 91630ea: Codex now starts inside an app boundary. Adapters can declare a `stateHome`; an OS-confined spawn gets an isolated per-session home (the session's adapter config dir) with only the declared login files linked back from the real one. Codex declares `CODEX_HOME` / `.codex` sharing `auth.json`, and the codex transcript exporter reads a confined session's rollouts from its own home.
- Updated dependencies [4c9745d]
- Updated dependencies [91630ea]
  - @agentproto/driver-agent-cli@2.9.0

## 2.0.21

### Patch Changes

- Updated dependencies [f4ac811]
- Updated dependencies [58d5a41]
  - @agentproto/driver-agent-cli@2.8.0

## 2.0.20

### Patch Changes

- @agentproto/driver-agent-cli@2.7.1

## 2.0.19

### Patch Changes

- Updated dependencies [a878968]
  - @agentproto/driver-agent-cli@2.7.0

## 2.0.18

### Patch Changes

- Updated dependencies [85051ab]
  - @agentproto/driver-agent-cli@2.6.4

## 2.0.17

### Patch Changes

- @agentproto/driver-agent-cli@2.6.3

## 2.0.16

### Patch Changes

- Updated dependencies [6bace2a]
  - @agentproto/driver-agent-cli@2.6.2

## 2.0.15

### Patch Changes

- Updated dependencies [3d9626a]
  - @agentproto/driver-agent-cli@2.6.1

## 2.0.14

### Patch Changes

- Updated dependencies [6a1bedc]
  - @agentproto/driver-agent-cli@2.6.0

## 2.0.13

### Patch Changes

- Updated dependencies [9a5730d]
  - @agentproto/driver-agent-cli@2.5.1

## 2.0.12

### Patch Changes

- ab7970c: Sync native OpenAI pricing table and codex model menu to GPT-6; automate native-vendor catalog sync
- c5b35b0: Bump pinned ACP wrapper `@agentclientprotocol/codex-acp` from 1.10.0 to 1.13.1 (bundles Codex 0.156.1); sync the stale `CODEX.md` manifest (was 1.1.14) with the new pin and the `npm ls -g` presence probe.
- Updated dependencies [8c74864]
- Updated dependencies [dc87d79]
- Updated dependencies [583ee19]
- Updated dependencies [c9e8318]
  - @agentproto/driver-agent-cli@2.5.0

## 2.0.11

### Patch Changes

- Updated dependencies [c27f0b8]
  - @agentproto/driver-agent-cli@2.4.4

## 2.0.10

### Patch Changes

- @agentproto/driver-agent-cli@2.4.3

## 2.0.9

### Patch Changes

- 44eb515: Replace registry-query version checks (`npm view`) with local presence probes (`npm ls -g` / binary `--version`) so `install` no longer reports "already installed" on machines with nothing installed.
- 66e636b: Fix `version_check` to probe local presence (`npm ls -g` / binary `--version`) instead of the npm registry, so `install` no longer reports "already installed" on machines with nothing installed; add read-only freshness tooling: `agentproto adapters outdated` and `agentproto --version --check-updates` (new exported `registry/freshness` module).

## 2.0.8

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [2f37e7b]
  - @agentproto/driver-agent-cli@2.4.2

## 2.0.7

### Patch Changes

- @agentproto/driver-agent-cli@2.4.1

## 2.0.6

### Patch Changes

- Updated dependencies [dfda0b1]
- Updated dependencies [f0c51a7]
- Updated dependencies [12bb9e8]
  - @agentproto/driver-agent-cli@2.4.0

## 2.0.5

### Patch Changes

- Updated dependencies [76f2c78]
- Updated dependencies [64088e0]
- Updated dependencies [e3ad769]
  - @agentproto/driver-agent-cli@2.3.1

## 2.0.4

### Patch Changes

- Updated dependencies [27a22ca]
- Updated dependencies [ce7cbb7]
- Updated dependencies [cbe11c2]
  - @agentproto/driver-agent-cli@2.3.0

## 2.0.3

### Patch Changes

- a6b06b2: Three adapter infrastructure fixes:
  1. Codex model list expanded from 8 to ~40 models — covers GPT-5 family
     (5/5.1/5.2/5.4/5.5), GPT-5.6 (luna/sol/terra), GPT-4.1/4o, and
     o-series reasoning models (o1/o3/o4-mini).
  2. CLI `agentproto install <slug>` now drives a generic ACP agent's
     `install_hint` through the shared hint parser (new `install-hint.ts`
     module, extracted from `install-driver.ts` to break a circular dep).
     The `vendored` install step checks if the binary is already on PATH,
     runs npm/uv/pip/brew/cargo/go hints when recognized, and fails loud
     with an actionable message otherwise.
  3. `binOnPath` in `acp-generic.ts` now checks well-known package-manager
     install directories (`~/.local/bin`, `~/.cargo/bin`, `~/go/bin`,
     `/opt/homebrew/bin`, `/usr/local/bin`) as a fallback when PATH hasn't
     picked them up yet — fixes adapters installed via `uv tool install`
     not showing as "available" until the daemon restarts.

  Also: modelDerivedApiKey provider resolution for adapters like mastra-agent.

- Updated dependencies [bf3407e]
- Updated dependencies [82ca9e6]
  - @agentproto/driver-agent-cli@2.2.2

## 2.0.2

### Patch Changes

- Updated dependencies [08bcd4a]
  - @agentproto/driver-agent-cli@2.2.1

## 2.0.1

### Patch Changes

- Updated dependencies [3e187e5]
- Updated dependencies [492240c]
  - @agentproto/driver-agent-cli@2.2.0

## 2.0.0

### Major Changes

- c064bc7: migrate Codex adapter to @agentclientprotocol/codex-acp bridge
- c064bc7: Migrate Codex adapter to maintained `@agentclientprotocol/codex-acp` bridge: removed fixed model defaults, switched model delivery from CLI args to ACP session config, changed model option from enum to dynamic string type. Simplified runtime to treat Codex generically (no special auth-awareness); removed `detectCodexAuthMode()` and related detection logic. Updated all test fixtures and documentation references.

### Patch Changes

- 3865de6: Add file-based ("external") subscription login support for Codex and future adapters (Gemini). File-based subscriptions have the CLI read its own login file (~/.codex/auth.json), so the daemon injects NOTHING and only scrubs conflicting api-key environment variables, maintaining the money-safety invariant that no OAuth bearer is ever written to an api-key channel.

  Includes:
  - New `authSubscription: { external: true }` shape in adapter manifests for CLI-resident login files
  - `verifyLocalLoginPresent()` function to fail-loud on missing external login before spawn
  - Comprehensive test coverage for both profile-based and config-based spawn paths
  - VSCode UI integration for "Use my existing Codex login" option
  - Documentation explaining both bearer-injection (Claude Code) and file-based (Codex/Gemini) shapes

- 42f1217: Fix routing and credential injection for gateway-routed adapters (D1-D5)
  - D1: Base URL injection gate — skip gateway baseUrl for derived-from-model adapters (hermes); fail loud when adapter can neither accept baseUrl nor derive its route
  - D2: Wire model form — generalized stripFixedNativeVendor for fixed-provider adapters (codex/openai, codex/gpt-5 not openai/gpt-5)
  - D3: Model-derived provider precedence — adapter-declared modelProviders wins over global catalog routing (pi bills kimi via moonshot, not openrouter)
  - D4: Gateway credential injection — resolveAuthSpec honors adapter-declared gatewayAuth.setEnv instead of preset keyEnv (claude-sdk reads ANTHROPIC_AUTH_TOKEN, not OPENROUTER_API_KEY)
  - D5: LLM endpoint adoption — status report never contradicts (running:false, healthy:true); adopt external healthy endpoints as owner:external with probed model list

  New exports: LlmEndpointStatusReport, stripFixedNativeVendor, routeSelection in AgentAdapterResolver.

- Updated dependencies [c736c02]
- Updated dependencies [8367648]
- Updated dependencies [93e6309]
- Updated dependencies [c506d87]
- Updated dependencies [392021a]
- Updated dependencies [3865de6]
- Updated dependencies [5643cb6]
- Updated dependencies [42f1217]
- Updated dependencies [4542ca3]
- Updated dependencies [c064bc7]
- Updated dependencies [4832ced]
  - @agentproto/driver-agent-cli@2.1.0

## 1.0.1

### Patch Changes

- Updated dependencies [cc00682]
  - @agentproto/driver-agent-cli@2.0.1

## 1.0.0

### Major Changes

- 92c1c51: Narrow AgentCliMode.kind to "context"; drop posture/route modes from claude-code, codex, opencode

### Patch Changes

- b16bb83: Add SessionConfig axes type + decomposeMode/composeMode shim (SPEC §3.1)
- Updated dependencies [1411e36]
- Updated dependencies [b16bb83]
- Updated dependencies [a021138]
- Updated dependencies [9fab1ad]
- Updated dependencies [92c1c51]
- Updated dependencies [48c55d5]
  - @agentproto/driver-agent-cli@2.0.0

## 0.2.2

### Patch Changes

- 68d3093: Add models.apply:"arg" for CLI-argument model selection; fix codex-acp model spawn crash
- Updated dependencies [dd3386d]
- Updated dependencies [2f8ba2d]
- Updated dependencies [68d3093]
  - @agentproto/driver-agent-cli@1.2.0

## 0.2.1

### Patch Changes

- Updated dependencies [9cec8c5]
- Updated dependencies [8d73291]
  - @agentproto/driver-agent-cli@1.1.0

## 0.2.0

### Minor Changes

- d425044: Add catalog-sourced billing-credential resolver for all adapters

### Patch Changes

- 7b53b8c: Relicense all packages from MIT to Apache-2.0
- Updated dependencies [7b53b8c]
- Updated dependencies [049c2fe]
- Updated dependencies [0ea6fc1]
- Updated dependencies [386a573]
- Updated dependencies [c036f59]
- Updated dependencies [76747fc]
- Updated dependencies [d425044]
- Updated dependencies [2d94149]
  - @agentproto/driver-agent-cli@1.0.0

## 0.1.2

### Patch Changes

- Updated dependencies [6b8b023]
- Updated dependencies [7142f1c]
- Updated dependencies [6f867e1]
- Updated dependencies [6c83622]
- Updated dependencies [3a76562]
- Updated dependencies [b65ca15]
- Updated dependencies [a28bebc]
- Updated dependencies [7f8b45a]
  - @agentproto/driver-agent-cli@0.4.0

## 0.1.1

### Patch Changes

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
