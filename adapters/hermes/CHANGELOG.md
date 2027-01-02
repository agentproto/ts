# @agentproto/adapter-hermes

## 0.7.4

### Patch Changes

- Updated dependencies [9dfc93a]
- Updated dependencies [81e4ee5]
- Updated dependencies [8370638]
- Updated dependencies [efe3afa]
- Updated dependencies [f4bac7b]
- Updated dependencies [acecea5]
- Updated dependencies [b65741a]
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
  - @agentproto/provider-kit@0.9.1
  - @agentproto/model-catalog@0.23.0

## 0.7.3

### Patch Changes

- Updated dependencies [ca53b80]
- Updated dependencies [86a79f0]
- Updated dependencies [0299a1a]
  - @agentproto/model-catalog@0.22.2
  - @agentproto/harness@4.9.0

## 0.7.2

### Patch Changes

- Updated dependencies [85b48b6]
- Updated dependencies [79f2be7]
- Updated dependencies [fae136d]
- Updated dependencies [d900260]
- Updated dependencies [632c447]
- Updated dependencies [16ee026]
  - @agentproto/harness@4.8.0
  - @agentproto/model-catalog@0.22.1

## 0.7.1

### Patch Changes

- Updated dependencies [dba8709]
- Updated dependencies [3287630]
- Updated dependencies [e060aed]
- Updated dependencies [f21f816]
- Updated dependencies [053219d]
- Updated dependencies [e47c53b]
- Updated dependencies [cf7e855]
- Updated dependencies [df8cc7a]
  - @agentproto/harness@4.7.0
  - @agentproto/provider-kit@0.9.0
  - @agentproto/model-catalog@0.22.0

## 0.7.0

### Minor Changes

- 76ee4ad: Commands run by a guarded hermes session go through the command guard again. Hermes takes its terminal PATH from a login shell, whose startup files put the real tools ahead of the guard's shims: the session's own `config.yaml` now adds a last `terminal.shell_init_files` entry that puts the shims back first, after the operator's list or the profiles hermes reads by default. The session's `gateway` settings are also written as a plain mapping when the operator's config has no `gateway` section, instead of a form hermes loads as a list. `@agentproto/harness` exports `GUARDED_SESSION_ENV`. Commands hermes runs in its background mode do not read that list and are not covered.
- 80acbf9: Support Hermes Agent 1.x (0.13+ still works). Since 1.x one background gateway per `HERMES_HOME` runs every session with the env of the first client, so two sessions on `~/.hermes` could share a system prompt and an API key. Each hermes session now gets its own private `HERMES_HOME` (its adapter config dir), and its gateway stops with it, or 60 to 90 s later if agentproto died.

  Logins, `SOUL.md`, memories, skills and installed plugins stay shared with `~/.hermes`. What changes: settings, cron jobs and plugins made from inside a session stay in that session, a session no longer connects to your messaging platforms, and `hermes sessions list` does not show it unless `HERMES_HOME` points at its home. The `lean` mode no longer passes `--ignore-user-config`, a measured no-op that 1.x refuses over ACP.

  `session_restart` and a prompt after a daemon restart now bring back a hermes session's real conversation, not a summary. A session started before this version is not loaded natively any more: prompting or restarting it starts a fresh one with its transcript handed over, and `agent_start` with its id fails with a clear message. A restart that changes the system prompt now takes effect on 1.x, which otherwise keeps the first one.

  `AgentCliStateHome` gains `isolate: "always"`, `shareReadOnly`, `disposable`, and the code-only hooks `prepare` and `release`.

### Patch Changes

- 388c74c: A Hermes session keeps `terminal.cwd: .` from the operator's config. The session's own copy turned the lone dot into `.nan`, so Hermes warned on every start that the directory does not exist.
- 4a6d970: Hermes 1.x sessions no longer finish "an interrupted source update" at every start. Each private session home reached the installed tools through its own link, and Hermes fingerprints its shared install with that path, so every new session (and then the operator's own `hermes`) found the install outdated and ran the end of an update, over the network, before answering. The session now gets `HERMES_RUNTIME_DIR` pointing at the operator's real tool store.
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

## 0.6.16

### Patch Changes

- Updated dependencies [14fd16d]
- Updated dependencies [c037e3e]
- Updated dependencies [92c7ad7]
  - @agentproto/model-catalog@0.21.0
  - @agentproto/harness@4.5.6

## 0.6.15

### Patch Changes

- Updated dependencies [13bf660]
- Updated dependencies [4697000]
  - @agentproto/model-catalog@0.20.0
  - @agentproto/harness@4.5.5

## 0.6.14

### Patch Changes

- Updated dependencies [44f0b6c]
- Updated dependencies [1f81d2d]
- Updated dependencies [0a6d9f8]
- Updated dependencies [1de6db6]
- Updated dependencies [3de5698]
  - @agentproto/harness@4.5.4
  - @agentproto/model-catalog@0.19.1

## 0.6.13

### Patch Changes

- Updated dependencies [47e0e0f]
- Updated dependencies [f14cc9f]
  - @agentproto/model-catalog@0.19.0

## 0.6.12

### Patch Changes

- 9b14e0b: `@agentproto/provider-kit` exports a typed `loadModule(spec, guard)` and a single `openSqlite()` for `node:sqlite`, replacing the per-adapter copies. The shared `WebSocketLike` now accepts the `ws` library and browser sockets directly, so callers no longer cast.

  Type note: the `WebSocketLike` exported by `@agentproto/acp/tunnel` no longer declares `removeEventListener` (the adapter never called it), so a value typed as that interface can no longer call it.

- Updated dependencies [ec159f9]
- Updated dependencies [b5c61ba]
- Updated dependencies [3852d25]
- Updated dependencies [4200dbc]
- Updated dependencies [386d931]
- Updated dependencies [f2a780e]
- Updated dependencies [9b14e0b]
  - @agentproto/model-catalog@0.18.0
  - @agentproto/provider-kit@0.8.0
  - @agentproto/harness@4.5.3

## 0.6.11

### Patch Changes

- Updated dependencies [f6d0d13]
  - @agentproto/model-catalog@0.17.6

## 0.6.10

### Patch Changes

- Updated dependencies [d0dd0df]
- Updated dependencies [6feca8c]
  - @agentproto/model-catalog@0.17.5
  - @agentproto/harness@4.5.2

## 0.6.9

### Patch Changes

- Updated dependencies [af78dae]
  - @agentproto/model-catalog@0.17.4

## 0.6.8

### Patch Changes

- Updated dependencies [a9c5361]
- Updated dependencies [5a4953d]
  - @agentproto/model-catalog@0.17.3
  - @agentproto/harness@4.5.1

## 0.6.7

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [d257ebc]
- Updated dependencies [0223ee2]
- Updated dependencies [e84f1d2]
- Updated dependencies [ba0bee4]
  - @agentproto/harness@4.5.0
  - @agentproto/model-catalog@0.17.2
  - @agentproto/provider-kit@0.7.2

## 0.6.6

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [7b7be14]
- Updated dependencies [74b5f86]
- Updated dependencies [d4fc593]
  - @agentproto/model-catalog@0.17.1
  - @agentproto/harness@4.4.2
  - @agentproto/provider-kit@0.7.1

## 0.6.5

### Patch Changes

- Updated dependencies [4b307d0]
- Updated dependencies [42ab0c0]
  - @agentproto/model-catalog@0.17.0
  - @agentproto/harness@4.4.1

## 0.6.4

### Patch Changes

- Updated dependencies [724c77c]
- Updated dependencies [ad0fe72]
  - @agentproto/harness@4.4.0

## 0.6.3

### Patch Changes

- Updated dependencies [f4a1f64]
  - @agentproto/harness@4.3.0

## 0.6.2

### Patch Changes

- Updated dependencies [537e9ef]
- Updated dependencies [d33d2e4]
- Updated dependencies [468cbc4]
  - @agentproto/model-catalog@0.16.2
  - @agentproto/harness@4.2.0

## 0.6.1

### Patch Changes

- Updated dependencies [b84d691]
  - @agentproto/model-catalog@0.16.1

## 0.6.0

### Minor Changes

- 8075ad4: Hermes sessions started with a Hugging Face access profile now work end to end: the profile resolver injects `HF_TOKEN` (keychain, never a plaintext file) and the model is sent as `huggingface:<model>` so Hermes selects its native `huggingface` provider per session (its config.yaml `model.provider` otherwise wins over env). The hermes manifest declares `HF_TOKEN` as a provider key.

### Patch Changes

- d1da214: hermes on the Hugging Face gateway: the session descriptor now names `huggingface` as `adapterProvider` (was the manifest's `openrouter`), and cost is priced from the catalogue's per-model/provider HF route table. hermes' own bogus `estimated_cost_usd` for HF sessions (e.g. $4494 for 18k tokens) is ignored, and a model with no published price shows as unpriced instead of a wrong figure.
- 5b792bc: Remove private product and repository names from comments, docs, examples and tests.

  `@agentproto/auth` no longer ships a vendor provider: the `acmeAuthProvider`-style builtin export is removed and `BUILTIN_AUTH_PROVIDERS` is empty, so the registry starts empty. A host declares its own provider with `parseAuthProviderManifest` (or `defineAuthProvider`) and `registerAuthProvider`, which already existed. Breaking for code that imported the old export or looked the old id up without registering it.

  `@agentproto/role-catalog`: the legacy role map export is now `LEGACY_OPERATOR_ROLE_MAP`.

  `@agentproto/apps` (session-steward): new `extraClosableOrigins` input appended to the closable origin list in force. The generic default roots are `orchestrator` and `orchestrator:*`; a host that stamps its own root label adds it with `extraClosableOrigins`.

  The private Replicate fine-tune entry is dropped from the model catalog.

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
- Updated dependencies [765660d]
- Updated dependencies [1741e68]
- Updated dependencies [5b792bc]
- Updated dependencies [d1b33fa]
- Updated dependencies [89258dd]
  - @agentproto/model-catalog@0.16.0
  - @agentproto/provider-kit@0.7.0
  - @agentproto/harness@4.1.0

## 0.5.12

### Patch Changes

- Updated dependencies [b24f77a]
- Updated dependencies [97f8867]
  - @agentproto/model-catalog@0.15.3

## 0.5.11

### Patch Changes

- Updated dependencies [5600477]
- Updated dependencies [c6d6c8f]
- Updated dependencies [f001d73]
  - @agentproto/model-catalog@0.15.2
  - @agentproto/harness@4.0.0

## 0.5.10

### Patch Changes

- Updated dependencies [1c3c800]
- Updated dependencies [ae6751d]
  - @agentproto/model-catalog@0.15.1
  - @agentproto/harness@3.1.0

## 0.5.9

### Patch Changes

- Updated dependencies [2d5f4b9]
- Updated dependencies [1b66f60]
- Updated dependencies [7f8bf00]
- Updated dependencies [1b66f60]
  - @agentproto/model-catalog@0.15.0
  - @agentproto/harness@3.0.1

## 0.5.8

### Patch Changes

- c53688d: Remove the `defineAgentCli` export from `@agentproto/harness` (it aliased `defineHarness`; use `defineHarness`) and the `defineAgencyV2` export from `@agentproto/agency` (it aliased `defineAgency`; use `defineAgency`). The nine deprecated re-export shim packages are deleted from the repo; use their replacements (`provider-kit`, `agency`, `app`, `doctype`, `harness`, `inference-endpoint`, `bridge`, `pairing`, `processor`). The in-repo adapters and the CLI now call `defineHarness`; no behaviour change.
- 11b18bf: AIP-72 memory follow-ups. The spawn digest now follows section 9 resolution step 3: an adapter whose `capabilities.memory.inject` is `none`, or that declares no memory capability, gets no digest; only `system-prompt` (with a usable channel) and the `native-dir` fallback carry it. codex, hermes, opencode and pi, which have a system-prompt channel, now declare `memory: { inject: "system-prompt", capture: "none" }` so they keep the digest. `session_restart` now carries the spawn role (`meta.role`), so the memory commit gate gives the same answer before and after a restart. `@agentproto/memory` documents the unfilled `tags` default in `validateMemory` and scopes the `renderMemory` status-rewrite note to files it wrote.
- Updated dependencies [68c476e]
- Updated dependencies [da71f8c]
- Updated dependencies [0e0fd10]
- Updated dependencies [18584b5]
- Updated dependencies [c350f3a]
- Updated dependencies [c53688d]
- Updated dependencies [3f90a9d]
- Updated dependencies [f1dab61]
- Updated dependencies [dd134f4]
- Updated dependencies [18584b5]
- Updated dependencies [c350f3a]
- Updated dependencies [30961a9]
- Updated dependencies [dd134f4]
- Updated dependencies [30961a9]
  - @agentproto/harness@3.0.0
  - @agentproto/model-catalog@0.14.1
  - @agentproto/provider-kit@0.6.0

## 0.5.7

### Patch Changes

- 7a90c4b: AIP-45 step 2 of 2: the runner formerly published as `@agentproto/driver-agent-cli` now ships as `@agentproto/harness` (on npm since 2.15.0). It gains `defineHarness`, an alias of `defineAgentCli` registered as the AIP-70 `harness/v1` entry, and `SPEC_NAME` is `harness/v1`.

  Users of the old session presets move to `@agentproto/session-presets`; users of `@agentproto/driver-agent-cli` move to `@agentproto/harness` (same API, `defineHarness` added). `@agentproto/driver-agent-cli` stays published as a deprecated shim that re-exports the harness package unchanged, so existing installs keep working.

  The switched dependents only rename their dependency and import specifiers, hence the patch bumps.

- Updated dependencies [7a90c4b]
- Updated dependencies [d3ce829]
- Updated dependencies [8d8c10c]
- Updated dependencies [8d53429]
- Updated dependencies [84ac51b]
- Updated dependencies [76003b9]
- Updated dependencies [8d53429]
- Updated dependencies [d3ce829]
  - @agentproto/harness@2.16.0
  - @agentproto/model-catalog@0.14.0
  - @agentproto/provider-kit@0.5.0

## 0.5.6

### Patch Changes

- Updated dependencies [9bf6d95]
- Updated dependencies [e613028]
- Updated dependencies [e613028]
- Updated dependencies [9bf6d95]
- Updated dependencies [c14b061]
  - @agentproto/model-catalog@0.13.2
  - @agentproto/driver-agent-cli@2.15.0

## 0.5.5

### Patch Changes

- Updated dependencies [b2593c3]
  - @agentproto/driver-agent-cli@2.14.0

## 0.5.4

### Patch Changes

- Updated dependencies [bec9df2]
  - @agentproto/model-catalog@0.13.1
  - @agentproto/driver-agent-cli@2.13.3

## 0.5.3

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
  - @agentproto/provider-kit@0.4.7

## 0.5.2

### Patch Changes

- Updated dependencies [28a2949]
  - @agentproto/model-catalog@0.12.7

## 0.5.1

### Patch Changes

- Updated dependencies [989828b]
- Updated dependencies [a21b38b]
- Updated dependencies [6796022]
- Updated dependencies [c6ac536]
  - @agentproto/model-catalog@0.12.6
  - @agentproto/driver-agent-cli@2.13.1

## 0.5.0

### Minor Changes

- e1a291b: feat(adapter-hermes): system-prompt channel via an agentproto hermes plugin — ships a bundled `agentproto-system-prompt` hermes plugin (reads `AGENTPROTO_SYSTEM_PROMPT_FILE`, registers cache-safe sections at `after_memory`, frozen at session start), `hermesSystemPromptPluginStatus`/`installHermesSystemPromptPlugin` helpers, and `agentproto adapters hermes-plugin status|install [--enable] [--json]` (enable = explicit consent via `hermes plugins enable`). Delivery budget `MAX_HERMES_SYSTEM_PROMPT_CHARS` = 7500. The driver gains the `env-file` `systemPrompt` channel (writes `<session config dir>/agentproto-system-prompt.md`, a private temp dir when none, removed on close; points the declared env var at it), and the runtime wires it end to end: the hermes resolver entry sets `supportsSystemPrompt` only while the plugin is installed AND enabled (checked per spawn), `systemPromptMaxChars`/`systemPromptUnavailable` degrade an over-limit or unavailable channel to a first-prompt prefix + a warning naming the limit or the install command (session-spawn, workflow agent host, restart, and agent projection).

### Patch Changes

- 5d2f4b3: Harness freshness + safe upgrades: `agentproto harness outdated|check|upgrade`. Adapters can now declare an AIP-45 `upgrade` block (latest-version source, in-place upgrade argv, optional exact-version rollback); the six globally-installed harnesses (opencode, hermes, gemini, pi, mastracode, copilot-cli) declare one. `upgrade` re-runs an ACP smoke probe (initialize + session/new, no prompt) after every upgrade and rolls back to the recorded previous version when it fails, guarded by the `version_check.range` check and a live-daemon-session check (both bypassable with `--force`).
- Updated dependencies [24f1cf5]
- Updated dependencies [5d2f4b3]
- Updated dependencies [e1a291b]
- Updated dependencies [c1e3dfd]
  - @agentproto/driver-agent-cli@2.13.0

## 0.4.38

### Patch Changes

- Updated dependencies [245ece0]
  - @agentproto/driver-agent-cli@2.12.0

## 0.4.37

### Patch Changes

- Updated dependencies [7609bc1]
  - @agentproto/model-catalog@0.12.5

## 0.4.36

### Patch Changes

- Updated dependencies [0c2ea34]
- Updated dependencies [7eea847]
  - @agentproto/model-catalog@0.12.4
  - @agentproto/driver-agent-cli@2.11.0

## 0.4.35

### Patch Changes

- Updated dependencies [5c1b40d]
- Updated dependencies [120cbbc]
- Updated dependencies [00fed67]
- Updated dependencies [c982376]
- Updated dependencies [00fed67]
  - @agentproto/model-catalog@0.12.3
  - @agentproto/driver-agent-cli@2.10.0

## 0.4.34

### Patch Changes

- Updated dependencies [66a2708]
  - @agentproto/model-catalog@0.12.2

## 0.4.33

### Patch Changes

- Updated dependencies [e927cb2]
- Updated dependencies [4c9745d]
- Updated dependencies [91630ea]
  - @agentproto/model-catalog@0.12.1
  - @agentproto/driver-agent-cli@2.9.0

## 0.4.32

### Patch Changes

- Updated dependencies [796e0f3]
- Updated dependencies [a5050a6]
- Updated dependencies [3e46f5a]
- Updated dependencies [7c06811]
  - @agentproto/model-catalog@0.12.0

## 0.4.31

### Patch Changes

- Updated dependencies [5f4f30d]
  - @agentproto/model-catalog@0.11.4

## 0.4.30

### Patch Changes

- Updated dependencies [f4ac811]
- Updated dependencies [58d5a41]
  - @agentproto/driver-agent-cli@2.8.0

## 0.4.29

### Patch Changes

- @agentproto/driver-agent-cli@2.7.1

## 0.4.28

### Patch Changes

- Updated dependencies [a878968]
  - @agentproto/driver-agent-cli@2.7.0

## 0.4.27

### Patch Changes

- Updated dependencies [85051ab]
  - @agentproto/driver-agent-cli@2.6.4

## 0.4.26

### Patch Changes

- @agentproto/driver-agent-cli@2.6.3

## 0.4.25

### Patch Changes

- Updated dependencies [6bace2a]
  - @agentproto/driver-agent-cli@2.6.2

## 0.4.24

### Patch Changes

- Updated dependencies [3d9626a]
  - @agentproto/driver-agent-cli@2.6.1

## 0.4.23

### Patch Changes

- Updated dependencies [88f2836]
- Updated dependencies [6a1bedc]
  - @agentproto/provider-kit@0.4.6
  - @agentproto/driver-agent-cli@2.6.0

## 0.4.22

### Patch Changes

- Updated dependencies [d2df24b]
  - @agentproto/model-catalog@0.11.3

## 0.4.21

### Patch Changes

- Updated dependencies [d4ac86e]
- Updated dependencies [d000369]
- Updated dependencies [d4ac86e]
  - @agentproto/model-catalog@0.11.2

## 0.4.20

### Patch Changes

- 37ca1e3: Add cache/reasoning token detail and session_usage subtree rollup
- Updated dependencies [fa1bfdd]
- Updated dependencies [68ffab8]
- Updated dependencies [b297612]
- Updated dependencies [9a5730d]
  - @agentproto/model-catalog@0.11.1
  - @agentproto/driver-agent-cli@2.5.1

## 0.4.19

### Patch Changes

- Updated dependencies [ab7970c]
- Updated dependencies [0179144]
- Updated dependencies [65777ee]
- Updated dependencies [8c74864]
- Updated dependencies [dc87d79]
- Updated dependencies [583ee19]
- Updated dependencies [c9e8318]
  - @agentproto/model-catalog@0.11.0
  - @agentproto/driver-agent-cli@2.5.0

## 0.4.18

### Patch Changes

- Updated dependencies [c5b9e2b]
  - @agentproto/model-catalog@0.10.3

## 0.4.17

### Patch Changes

- Updated dependencies [2aadecc]
- Updated dependencies [cbb8743]
  - @agentproto/model-catalog@0.10.2

## 0.4.16

### Patch Changes

- Updated dependencies [5aad102]
- Updated dependencies [e3054e1]
- Updated dependencies [f30c959]
  - @agentproto/model-catalog@0.10.1
  - @agentproto/provider-kit@0.4.5

## 0.4.15

### Patch Changes

- Updated dependencies [9c31c86]
- Updated dependencies [4ade388]
- Updated dependencies [f89414a]
- Updated dependencies [ea6757f]
- Updated dependencies [c27f0b8]
- Updated dependencies [9c31c86]
  - @agentproto/model-catalog@0.10.0
  - @agentproto/driver-agent-cli@2.4.4
  - @agentproto/provider-kit@0.4.4

## 0.4.14

### Patch Changes

- 750839b: Test-only: replace presence-only env gates for live e2e suites (moonshot, hermes bin, Box, e2b/OpenRouter) with runtime preflight credential/capability probes that skip loudly on definitively dead credentials and run honestly on ambiguity.
  - @agentproto/driver-agent-cli@2.4.3

## 0.4.13

### Patch Changes

- Updated dependencies [bb3342f]
  - @agentproto/model-catalog@0.9.4

## 0.4.12

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [b70149b]
- Updated dependencies [2f37e7b]
  - @agentproto/model-catalog@0.9.3
  - @agentproto/driver-agent-cli@2.4.2
  - @agentproto/provider-kit@0.4.3

## 0.4.11

### Patch Changes

- Updated dependencies [692d659]
- Updated dependencies [6bfb633]
  - @agentproto/model-catalog@0.9.2
  - @agentproto/driver-agent-cli@2.4.1
  - @agentproto/provider-kit@0.4.2

## 0.4.10

### Patch Changes

- Updated dependencies [139c198]
  - @agentproto/model-catalog@0.9.1

## 0.4.9

### Patch Changes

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
  - @agentproto/provider-kit@0.4.2

## 0.4.8

### Patch Changes

- Updated dependencies [95f7b5e]
- Updated dependencies [e826a4a]
- Updated dependencies [76f2c78]
- Updated dependencies [64088e0]
- Updated dependencies [e3ad769]
- Updated dependencies [1fd4a15]
  - @agentproto/model-catalog@0.8.5
  - @agentproto/driver-agent-cli@2.3.1

## 0.4.7

### Patch Changes

- Updated dependencies [7b28edf]
- Updated dependencies [e8d39e8]
  - @agentproto/model-catalog@0.8.4

## 0.4.6

### Patch Changes

- Updated dependencies [27a22ca]
- Updated dependencies [ce7cbb7]
- Updated dependencies [cbe11c2]
  - @agentproto/driver-agent-cli@2.3.0

## 0.4.5

### Patch Changes

- ec9efa3: **Hermes nativeTerminalResume gated on Node ≥22.5** — hermes TUI uses node:sqlite which is unavailable on older runtimes; the capability is now computed at import time so restart falls back to ACP agent-cli instead of crashing.

  **augmentWithFsResume backfills adapterSessionId** — when never captured (session killed before ACP handshake), backfill it from filesystem probe so agent restart can attempt ACP-level resume in addition to PTY-native restart.

  **restartAsTerminal opens transcript on fallback** — when restart falls back to agent-cli (no PTY available), open the conversation transcript view instead of the agent-mirror pseudo-terminal.

- Updated dependencies [415044d]
- Updated dependencies [bf3407e]
- Updated dependencies [82ca9e6]
  - @agentproto/model-catalog@0.8.3
  - @agentproto/driver-agent-cli@2.2.2

## 0.4.4

### Patch Changes

- 665019a: **adapters/hermes:** Replace hand-maintained model allowlist with dynamic catalog-based menu from the shared provider catalog, keeping it in sync with all available OpenRouter and OpenAI models.

  **adapters/mastracode:** Replace static model allowlist with dynamic catalog-based menu; add `modelDerivedApiKey: true` for correct billing-auth eligibility.

  **adapters/pi:** Replace static model allowlist with dynamic catalog-based menu; add `modelDerivedApiKey: true` fixing moonshot profile eligibility (profile was rejected because `methodsForDirect()` returned empty without this flag).

- 6e1fcf3: Remove tilde-prefixed OpenRouter aliases and use non-throwing route resolution in widening
- Updated dependencies [2b58616]
- Updated dependencies [6e1fcf3]
  - @agentproto/model-catalog@0.8.2

## 0.4.3

### Patch Changes

- Updated dependencies [08bcd4a]
  - @agentproto/driver-agent-cli@2.2.1

## 0.4.2

### Patch Changes

- Updated dependencies [3e187e5]
- Updated dependencies [492240c]
  - @agentproto/driver-agent-cli@2.2.0

## 0.4.1

### Patch Changes

- Updated dependencies [c1399f3]
  - @agentproto/provider-kit@0.4.1

## 0.4.0

### Minor Changes

- 831d4f5: Implement route-selection axis for AIP-45 launch-menu drill-down (WP1): add declarative `routeSelection` field to adapter manifests (distinguishes "free" vs. "derived-from-model"), project it through resolve/runtime layers, enrich catalog with per-route `multiModel` flags and flat routes index for tier-pinning logic.
- f3b54ad: Implement harness capability discovery — a new layer that answers "what can this adapter actually DO on this host right now" by discovering credentials, providers, model-discovery mechanisms, endpoint compatibility, and application contracts at runtime. Each adapter optionally exports a `<camelSlug>Capabilities` strategy that parses its native config/creds stores (e.g., `~/.gemini/settings.json`, `~/.hermes/auth.json`) to report live state. Falls back gracefully to a pure manifest projection when no strategy is available or it throws. Never surfaces raw credential values — only presence, fingerprints, and last-4 chars. Exposed via the new `harness_capabilities` MCP tool and `@agentproto/cli`'s `listHarnessCapabilities` function.

### Patch Changes

- a88a78b: Fix model routing for multi-vendor gateways (OpenRouter/Requesty) by introducing route-identity suffixes. Add bare-product curation tolerance for existing allowlists on direct routes. Export a new `@agentproto/runtime/catalog-models` subpath for the vscode picker's unroutable-model warning.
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
- Updated dependencies [f3b54ad]
- Updated dependencies [42f1217]
- Updated dependencies [4542ca3]
- Updated dependencies [c064bc7]
- Updated dependencies [4832ced]
  - @agentproto/driver-agent-cli@2.1.0
  - @agentproto/provider-kit@0.4.0

## 0.3.4

### Patch Changes

- Updated dependencies [cc00682]
  - @agentproto/driver-agent-cli@2.0.1

## 0.3.3

### Patch Changes

- Updated dependencies [1411e36]
- Updated dependencies [b16bb83]
- Updated dependencies [a021138]
- Updated dependencies [9fab1ad]
- Updated dependencies [92c1c51]
- Updated dependencies [48c55d5]
  - @agentproto/driver-agent-cli@2.0.0

## 0.3.2

### Patch Changes

- Updated dependencies [dd3386d]
- Updated dependencies [2f8ba2d]
- Updated dependencies [68d3093]
  - @agentproto/driver-agent-cli@1.2.0

## 0.3.1

### Patch Changes

- Updated dependencies [9cec8c5]
- Updated dependencies [8d73291]
  - @agentproto/driver-agent-cli@1.1.0

## 0.3.0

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

## 0.2.0

### Minor Changes

- 6b8b023: Add bin_args_prepend, plumb options map, and declare lean modes on agent-CLI adapters
- 3a76562: Add models.deny to agent-CLI manifest; reserve Anthropic for claude-code

### Patch Changes

- 7142f1c: Add per-mode support status (active|noop|planned) to AIP-45 agent-CLI manifest
- 0ba77de: Add --pack fan-out install for skill CLI
- 2adc163: add shared Anthropic gateway presets and claude-code gateway modes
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

- 872226b: Add per-turn silence watchdog to ACP client to fix hermes hang-without-turn-end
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

- 5e908f8: add model/effort manifest options to hermes; fix researcher turn-end sequencing
- fc6fd0b: Add session cost/cap, wait:true one-shot, clean output, model echo, wait_for_any cursor

### Patch Changes

- 7542339: Fix hermes model selection (apply:"command") + wait_for_any fast-turn race
- Updated dependencies [04c9a5a]
- Updated dependencies [adf4583]
- Updated dependencies [c6a90e2]
- Updated dependencies [7542339]
- Updated dependencies [5c2063e]
- Updated dependencies [0022b2a]
- Updated dependencies [6587000]
- Updated dependencies [04c9a5a]
  - @agentproto/driver-agent-cli@0.2.0
