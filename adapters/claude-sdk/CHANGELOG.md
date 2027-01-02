# @agentproto/adapter-claude-sdk

## 0.7.58

### Patch Changes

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

## 0.7.57

### Patch Changes

- 0506588: Bump adapter npm pins to the latest minor/patch (smoke tested on the update PR).
- Updated dependencies [ca53b80]
- Updated dependencies [86a79f0]
- Updated dependencies [0299a1a]
  - @agentproto/model-catalog@0.22.2
  - @agentproto/harness@4.9.0

## 0.7.56

### Patch Changes

- 85b48b6: App sessions, and the commands they ask the daemon to run, no longer receive the daemon's whole environment. They get a short list of system and network variables, and what the launch sets: an agent keeps the credential chosen for it, or the key of its model's provider when none was chosen. The user's SSH agent is not passed to them. This holds on every machine, also where the operating system offers no confinement. **Behavior change for apps:** an app's agent, or a command it asks for, that relied on another key of the daemon's environment no longer finds it. git runs without the user's global settings in these commands, as in the agent. With `apps.door` on, a session is refused for a local address among what it is given or inherits, not for one elsewhere in the daemon's environment. An app's tools, services and workflow command steps are not affected, nor are the sessions the user starts outside an app.
- Updated dependencies [85b48b6]
- Updated dependencies [79f2be7]
- Updated dependencies [fae136d]
- Updated dependencies [d900260]
- Updated dependencies [632c447]
- Updated dependencies [16ee026]
  - @agentproto/harness@4.8.0
  - @agentproto/model-catalog@0.22.1

## 0.7.55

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

## 0.7.54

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

## 0.7.53

### Patch Changes

- Updated dependencies [14fd16d]
- Updated dependencies [c037e3e]
- Updated dependencies [92c7ad7]
  - @agentproto/model-catalog@0.21.0
  - @agentproto/harness@4.5.6

## 0.7.52

### Patch Changes

- Updated dependencies [13bf660]
- Updated dependencies [4697000]
  - @agentproto/model-catalog@0.20.0
  - @agentproto/harness@4.5.5

## 0.7.51

### Patch Changes

- dceffd6: Migrate the adapter ACP servers to the SDK 2 app API while retaining ACP v1 on the wire.
- 9eca1a9: Bump adapter npm pins to the latest minor/patch (smoke tested on the update PR).
- Updated dependencies [44f0b6c]
- Updated dependencies [1f81d2d]
- Updated dependencies [0a6d9f8]
- Updated dependencies [1de6db6]
- Updated dependencies [3de5698]
  - @agentproto/harness@4.5.4
  - @agentproto/model-catalog@0.19.1

## 0.7.50

### Patch Changes

- 5291832: Bump adapter npm pins to the latest minor/patch (smoke tested on the update PR).
- Updated dependencies [47e0e0f]
- Updated dependencies [f14cc9f]
  - @agentproto/model-catalog@0.19.0

## 0.7.49

### Patch Changes

- Updated dependencies [ec159f9]
- Updated dependencies [b5c61ba]
- Updated dependencies [4200dbc]
- Updated dependencies [386d931]
- Updated dependencies [f2a780e]
  - @agentproto/model-catalog@0.18.0
  - @agentproto/harness@4.5.3

## 0.7.48

### Patch Changes

- Updated dependencies [f6d0d13]
  - @agentproto/model-catalog@0.17.6

## 0.7.47

### Patch Changes

- 8cb97cc: Bump adapter npm pins to the latest minor/patch (smoke tested on the update PR).
- Updated dependencies [d0dd0df]
- Updated dependencies [6feca8c]
  - @agentproto/model-catalog@0.17.5
  - @agentproto/harness@4.5.2

## 0.7.46

### Patch Changes

- Updated dependencies [af78dae]
  - @agentproto/model-catalog@0.17.4

## 0.7.45

### Patch Changes

- Updated dependencies [a9c5361]
- Updated dependencies [5a4953d]
  - @agentproto/model-catalog@0.17.3
  - @agentproto/harness@4.5.1

## 0.7.44

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [d257ebc]
- Updated dependencies [0223ee2]
- Updated dependencies [e84f1d2]
- Updated dependencies [ba0bee4]
  - @agentproto/harness@4.5.0
  - @agentproto/model-catalog@0.17.2
  - @agentproto/provider-presets@0.7.4

## 0.7.43

### Patch Changes

- 74b5f86: Run every harness adapter on the latest upstream release. claude-agent-acp 0.114.0, Copilot CLI 1.0.118, Gemini CLI 0.71.1 (spawned with `--acp`), pi 1.7.0, OpenClaw 2026.11.13, opencode 1.19.6 and mastracode 0.50.3 are now pinned (npx target or npm install) with a matching version_check guard; codex's exact guard is resynced to 2.12.1. In-process adapters move to @mastra/core 1.86.0 (memory 1.41.3, libsql 1.32.0, mastracode 0.50.3) and the ACP SDK 1.9 line. The Mastra event mapper (harness, mastra-controller, mastra-agent) now reads the id-addressed `message_update` deltas of @mastra/core 1.86 and mastracode 0.50, which streamed no text before; mastra-agent keys each controller session on the ACP session id, and mastra-controller no longer closes an aborted run as completed.
- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [7b7be14]
- Updated dependencies [74b5f86]
- Updated dependencies [d4fc593]
  - @agentproto/model-catalog@0.17.1
  - @agentproto/harness@4.4.2
  - @agentproto/provider-presets@0.7.3

## 0.7.42

### Patch Changes

- Updated dependencies [4b307d0]
- Updated dependencies [42ab0c0]
  - @agentproto/model-catalog@0.17.0
  - @agentproto/harness@4.4.1

## 0.7.41

### Patch Changes

- Updated dependencies [724c77c]
- Updated dependencies [ad0fe72]
  - @agentproto/harness@4.4.0

## 0.7.40

### Patch Changes

- Updated dependencies [f4a1f64]
  - @agentproto/harness@4.3.0

## 0.7.39

### Patch Changes

- Updated dependencies [537e9ef]
- Updated dependencies [d33d2e4]
- Updated dependencies [468cbc4]
  - @agentproto/model-catalog@0.16.2
  - @agentproto/harness@4.2.0

## 0.7.38

### Patch Changes

- 8e61d2f: Weekly dependency refresh (minor-patch).
- Updated dependencies [b84d691]
  - @agentproto/model-catalog@0.16.1

## 0.7.37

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

## 0.7.36

### Patch Changes

- Updated dependencies [b24f77a]
- Updated dependencies [97f8867]
  - @agentproto/model-catalog@0.15.3

## 0.7.35

### Patch Changes

- Updated dependencies [5600477]
- Updated dependencies [c6d6c8f]
- Updated dependencies [f001d73]
  - @agentproto/model-catalog@0.15.2
  - @agentproto/harness@4.0.0

## 0.7.34

### Patch Changes

- Updated dependencies [1c3c800]
- Updated dependencies [ae6751d]
  - @agentproto/model-catalog@0.15.1
  - @agentproto/harness@3.1.0

## 0.7.33

### Patch Changes

- 40c527a: Keep both MCP servers when a session carries two entries under one name. An orchestrator spawn mounts the daemon's full `/mcp` self-mount and the scoped `/mcp/orchestrator` gateway both named `agentproto`; the SDK's name-keyed `mcpServers` record previously kept only the second, dropping the full gateway and every app UI tool (`agentproto_work_board`, `app_ui_*`). Later same-named servers now get a numeric suffix instead of overwriting the earlier one.
- Updated dependencies [2d5f4b9]
- Updated dependencies [1b66f60]
- Updated dependencies [7f8bf00]
- Updated dependencies [1b66f60]
  - @agentproto/model-catalog@0.15.0
  - @agentproto/harness@3.0.1

## 0.7.32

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

## 0.7.31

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

## 0.7.30

### Patch Changes

- Updated dependencies [9bf6d95]
- Updated dependencies [e613028]
- Updated dependencies [e613028]
- Updated dependencies [9bf6d95]
- Updated dependencies [c14b061]
  - @agentproto/model-catalog@0.13.2
  - @agentproto/driver-agent-cli@2.15.0

## 0.7.29

### Patch Changes

- Updated dependencies [b2593c3]
  - @agentproto/driver-agent-cli@2.14.0

## 0.7.28

### Patch Changes

- Updated dependencies [bec9df2]
  - @agentproto/model-catalog@0.13.1
  - @agentproto/driver-agent-cli@2.13.3

## 0.7.27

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

## 0.7.26

### Patch Changes

- Updated dependencies [28a2949]
  - @agentproto/model-catalog@0.12.7

## 0.7.25

### Patch Changes

- Updated dependencies [989828b]
- Updated dependencies [a21b38b]
- Updated dependencies [6796022]
- Updated dependencies [c6ac536]
  - @agentproto/model-catalog@0.12.6
  - @agentproto/driver-agent-cli@2.13.1

## 0.7.24

### Patch Changes

- Updated dependencies [24f1cf5]
- Updated dependencies [5d2f4b3]
- Updated dependencies [e1a291b]
- Updated dependencies [c1e3dfd]
  - @agentproto/driver-agent-cli@2.13.0

## 0.7.23

### Patch Changes

- Updated dependencies [245ece0]
  - @agentproto/driver-agent-cli@2.12.0

## 0.7.22

### Patch Changes

- Updated dependencies [7609bc1]
  - @agentproto/model-catalog@0.12.5

## 0.7.21

### Patch Changes

- Updated dependencies [0c2ea34]
- Updated dependencies [7eea847]
  - @agentproto/model-catalog@0.12.4
  - @agentproto/driver-agent-cli@2.11.0

## 0.7.20

### Patch Changes

- Updated dependencies [5c1b40d]
- Updated dependencies [120cbbc]
- Updated dependencies [00fed67]
- Updated dependencies [c982376]
- Updated dependencies [00fed67]
  - @agentproto/model-catalog@0.12.3
  - @agentproto/driver-agent-cli@2.10.0

## 0.7.19

### Patch Changes

- Updated dependencies [66a2708]
  - @agentproto/model-catalog@0.12.2

## 0.7.18

### Patch Changes

- Updated dependencies [e927cb2]
- Updated dependencies [4c9745d]
- Updated dependencies [91630ea]
  - @agentproto/model-catalog@0.12.1
  - @agentproto/driver-agent-cli@2.9.0

## 0.7.17

### Patch Changes

- Updated dependencies [796e0f3]
- Updated dependencies [a5050a6]
- Updated dependencies [3e46f5a]
- Updated dependencies [7c06811]
  - @agentproto/model-catalog@0.12.0

## 0.7.16

### Patch Changes

- Updated dependencies [5f4f30d]
  - @agentproto/model-catalog@0.11.4

## 0.7.15

### Patch Changes

- Updated dependencies [f4ac811]
- Updated dependencies [58d5a41]
  - @agentproto/driver-agent-cli@2.8.0

## 0.7.14

### Patch Changes

- @agentproto/driver-agent-cli@2.7.1

## 0.7.13

### Patch Changes

- Updated dependencies [a878968]
  - @agentproto/driver-agent-cli@2.7.0

## 0.7.12

### Patch Changes

- Updated dependencies [85051ab]
  - @agentproto/driver-agent-cli@2.6.4

## 0.7.11

### Patch Changes

- @agentproto/driver-agent-cli@2.6.3

## 0.7.10

### Patch Changes

- Updated dependencies [6bace2a]
  - @agentproto/driver-agent-cli@2.6.2

## 0.7.9

### Patch Changes

- Updated dependencies [3d9626a]
  - @agentproto/driver-agent-cli@2.6.1

## 0.7.8

### Patch Changes

- 88f2836: Weekly minor/patch dependency bumps across workspaces (@modelcontextprotocol/sdk 1.30.0 → 1.30.1, @anthropic-ai/claude-agent-sdk 0.3.282 → 0.3.283, turbo 2.10.12 → 2.11.5, @tauri-apps/* 2.12, @tanstack/react-query 5.104, e2b 2.51, @earendil-works/pi-tui 0.87, tsx 4.23.15, @types/vscode 1.138).
- Updated dependencies [6a1bedc]
  - @agentproto/driver-agent-cli@2.6.0

## 0.7.7

### Patch Changes

- Updated dependencies [d2df24b]
  - @agentproto/model-catalog@0.11.3

## 0.7.6

### Patch Changes

- d4ac86e: Tests: drop retired OpenCode Go model-id pins; the derived-menu equality already covers the roster.
- d4ac86e: Sync generated catalog data from the pinned provider sources: refreshed pricing (moonshot kimi-k2.6, minimax M2.7, deepseek/openrouter rows), removed delisted models (zai-org GLM-4.5/4.6-FP8/5.1-FP8, several opencode-go routes, baseten provider rows), and updated catalog-sync snapshot fixtures. Also replaces retired-id test pins (opencode-go `minimax-m2.5`/`omen-alpha`) with structural bounds in the claude-code, claude-sdk, and runtime model suites.
- Updated dependencies [d4ac86e]
- Updated dependencies [d000369]
- Updated dependencies [d4ac86e]
  - @agentproto/model-catalog@0.11.2

## 0.7.5

### Patch Changes

- Updated dependencies [fa1bfdd]
- Updated dependencies [68ffab8]
- Updated dependencies [b297612]
- Updated dependencies [9a5730d]
  - @agentproto/model-catalog@0.11.1
  - @agentproto/driver-agent-cli@2.5.1

## 0.7.4

### Patch Changes

- 8835dc3: Bump pinned ACP wrapper `@agentclientprotocol/claude-agent-acp` to 0.81.2 and `@anthropic-ai/claude-agent-sdk` to ^0.3.282 so `claude-opus-5-5` can spawn (requires Claude Code >= 2.1.280); sync `CLAUDE-CODE.md` manifest with the new pin.
- Updated dependencies [ab7970c]
- Updated dependencies [0179144]
- Updated dependencies [65777ee]
- Updated dependencies [8c74864]
- Updated dependencies [dc87d79]
- Updated dependencies [583ee19]
- Updated dependencies [c9e8318]
  - @agentproto/model-catalog@0.11.0
  - @agentproto/driver-agent-cli@2.5.0

## 0.7.3

### Patch Changes

- Updated dependencies [c5b9e2b]
  - @agentproto/model-catalog@0.10.3

## 0.7.2

### Patch Changes

- Updated dependencies [2aadecc]
- Updated dependencies [cbb8743]
  - @agentproto/model-catalog@0.10.2

## 0.7.1

### Patch Changes

- Updated dependencies [5aad102]
- Updated dependencies [e3054e1]
  - @agentproto/model-catalog@0.10.1

## 0.7.0

### Minor Changes

- ea6757f: Add OpenCode's two hosted endpoints as first-class billing providers: `opencode-go` (OpenCode Go, the flat subscription, 36 models) and `opencode` (OpenCode Zen, pay-as-you-go, 102 models). Two new catalog-sync generators (`llm:opencode-go`, `llm:opencode-zen`) source both from models.dev and emit `OPENCODE_GO_ROUTES` / `OPENCODE_ZEN_ROUTES`, each with a pruned per-provider snapshot rather than the 4.6 MB whole-ecosystem payload. Prices are used verbatim (models.dev already publishes USD per 1M tokens); zero-priced `-free` variants are kept, and cache multipliers are omitted where the base input price is 0.

  Route tables are keyed `<provider>/<bare-id>` (`opencode-go/glm-5.3`) — opencode's own config spelling, and the same string the runtime derives the billing endpoint from — so `resolveLlmModelRoute` resolves the OpenCode branch ahead of the direct-vendor branch. Neither table is spread into `LLM_PRICING_CATALOG`, so a bare `claude-sonnet-5` keeps meaning direct Anthropic rather than Zen pricing.

  Two Anthropic gateway presets (`opencode-go`, `opencode`) put each endpoint's Anthropic-surface models behind claude-code / claude-sdk — Zen's subset is the whole Claude family. Preset ids deliberately match the catalog route ids, since `resolveAuthSpec` resolves a spawn's base URL by route id. The opencode adapter now offers both endpoints in full in its generated model menu.

  Fixes two spillovers found along the way: `serviceableModelRoutes` no longer reports a spurious direct-vendor route for a self-routed id (`opencode/claude-sonnet-4-6` had picked up `anthropic` via `resolvePricing`'s substring fallback, loosening the money-safety guard and mis-routing the Configuration Lab), and `injectProviderKeysIntoEnv` now visits providers in sorted order so two providers sharing one env name (both OpenCode endpoints read `OPENCODE_API_KEY`) resolve deterministically instead of by `providers.json` write order.

### Patch Changes

- c27f0b8: Weekly minor/patch dependency bumps across workspaces (zod, @mastra/*, react, yaml, claude-agent-sdk, etc.).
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

## 0.6.2

### Patch Changes

- 750839b: Test-only: replace presence-only env gates for live e2e suites (moonshot, hermes bin, Box, e2b/OpenRouter) with runtime preflight credential/capability probes that skip loudly on definitively dead credentials and run honestly on ambiguity.
  - @agentproto/driver-agent-cli@2.4.3

## 0.6.1

### Patch Changes

- Updated dependencies [bb3342f]
  - @agentproto/model-catalog@0.9.4

## 0.6.0

### Minor Changes

- 0430a17: Expose idle timeout override for slow-but-healthy gateway models, and add GLM 5.3 Flash routing through @llm-endpoint.

### Patch Changes

- 81752fa: Update upstream dependencies for improved compatibility and stability: @anthropic-ai/claude-agent-sdk (0.3.263), @mastra/core (1.64.0), @mastra/memory (1.28.2), @types/react-dom (19.2.7), and @tauri-apps/plugin-opener (2.5.5).
- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [b70149b]
- Updated dependencies [2f37e7b]
  - @agentproto/model-catalog@0.9.3
  - @agentproto/driver-agent-cli@2.4.2
  - @agentproto/provider-presets@0.6.2

## 0.5.11

### Patch Changes

- Updated dependencies [692d659]
- Updated dependencies [6bfb633]
  - @agentproto/model-catalog@0.9.2
  - @agentproto/driver-agent-cli@2.4.1
  - @agentproto/provider-presets@0.6.1

## 0.5.10

### Patch Changes

- Updated dependencies [139c198]
  - @agentproto/model-catalog@0.9.1

## 0.5.9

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

## 0.5.8

### Patch Changes

- bcdff87: Fix: Fail fast on unrouted vendor/product model IDs to prevent silent billing issues.

  When a gateway model (e.g., `deepseek/deepseek-v4-flash-0731`) reaches `buildQueryOptions()` without a `base_url` to route it through, it would previously be sent directly to the real Anthropic API — resulting in one of three silent failures: an empty turn still billed, a 400 error, or worst, a silent fallback to a real Claude model billed to Anthropic. The guard now throws `UnroutedGatewayModelError` before any request is made, with a clear error message naming the model and suggesting the fix (set a `base_url` or request a native `claude-*` model instead).

  Exports the new `UnroutedGatewayModelError` class for pattern-matching if hosts wish to distinguish this failure mode.

- e2314b3: Weekly dependency update: minor/patch-range bumps across the workspace.
  - @mastra/core 1.57.0 → 1.59.0
  - @mastra/memory 1.26.0 → 1.26.2
  - @mastra/libsql 1.19.0 → 1.20.0
  - turbo 2.10.9 → 2.10.10
  - unpdf 1.8.0 → 1.8.1
  - e2b 2.38.2 → 2.39.0
  - @anthropic-ai/claude-agent-sdk 0.3.226/0.3.232 → 0.3.233
  - @earendil-works/pi-tui 0.84.1 → 0.84.2
  - mastracode 0.32.6 → 0.33.1

- b95e23b: Weekly dependency update: bump external dependencies to latest minor/patch versions.
  - @anthropic-ai/claude-agent-sdk 0.3.233 → 0.3.241
  - @ast-grep/napi 0.45.1 → 0.45.2
  - @mastra/core 1.59.0 → 1.61.0
  - @mastra/libsql 1.20.0 → 1.21.1
  - @mastra/memory 1.26.2 → 1.27.0
  - @tanstack/react-query 5.66.0 → 5.102.2
  - @types/react-dom 19.2.4 → 19.2.5
  - @types/vscode 1.90.0 → 1.134.0
  - e2b 2.39.0 → 2.45.0
  - mastracode 0.33.1 → 0.35.0
  - turbo 2.10.10 → 2.10.11

  No code changes; pnpm-lock.yaml updated to reflect new dependency versions.

- Updated dependencies [76f2c78]
- Updated dependencies [64088e0]
- Updated dependencies [e3ad769]
  - @agentproto/driver-agent-cli@2.3.1

## 0.5.7

### Patch Changes

- a02a5ea: Bump @anthropic-ai/claude-agent-sdk from 0.3.226 to 0.3.232 to align with Claude Code 2.1.232.
- Updated dependencies [132ffe5]
  - @agentproto/provider-presets@0.6.1

## 0.5.6

### Patch Changes

- Updated dependencies [27a22ca]
- Updated dependencies [0bdd564]
- Updated dependencies [ce7cbb7]
- Updated dependencies [cbe11c2]
  - @agentproto/driver-agent-cli@2.3.0
  - @agentproto/provider-presets@0.6.0

## 0.5.5

### Patch Changes

- Updated dependencies [bf3407e]
- Updated dependencies [82ca9e6]
  - @agentproto/driver-agent-cli@2.2.2

## 0.5.4

### Patch Changes

- e68c999: Weekly minor/patch dependency bump (w33). Fixes `TUI` class → `TuiMainScreen` rename from `@earendil-works/pi-tui` 0.84.1.

## 0.5.3

### Patch Changes

- Updated dependencies [08bcd4a]
  - @agentproto/driver-agent-cli@2.2.1

## 0.5.2

### Patch Changes

- Updated dependencies [3e187e5]
- Updated dependencies [492240c]
  - @agentproto/driver-agent-cli@2.2.0

## 0.5.1

### Patch Changes

- e7ab81a: Expose Kimi K3 model across adapters and llm-endpoint library. Adds direct moonshot routes and llm-endpoint proxy variants for unified model routing.
- 980276e: Router-aware LLM model enumeration for Requesty and HuggingFace.

  Introduces `listRouterLlmRoutes` to systematically enumerate all models a router serves, and enhances `getModelsByProvider` to fold these router tables into provider queries while deduplicating against OpenRouter's existing bare-id surface. Requesty and HuggingFace models now enumerate from their generated route tables as `vendor/product@router` ids. Claude SDK adapter adds Requesty model curation to its allowed list.

- Updated dependencies [832870d]
  - @agentproto/provider-presets@0.5.1

## 0.5.0

### Minor Changes

- c736c02: Dissociate auth profiles from routers/gateways and harness adapters. Session descriptors now carry explicit `harness`, `model`, `route`, and `accessProfile` identity. Runtime resolver derives api-key auth from the model and gateway route, injecting `base_url` + credential env without adapter hard-coding. Add native Moonshot support to `pi`, decouple `claude-sdk` from hard-coded gateway modes, and register a local `llm-endpoint` preset.
- 831d4f5: Implement route-selection axis for AIP-45 launch-menu drill-down (WP1): add declarative `routeSelection` field to adapter manifests (distinguishes "free" vs. "derived-from-model"), project it through resolve/runtime layers, enrich catalog with per-route `multiModel` flags and flat routes index for tier-pinning logic.
- f883915: Add extended idle timeout for tool execution in Claude SDK adapter. Prevents generation watchdog from aborting healthy long-running tool calls that legitimately go silent between `tool_use` and `tool_result` messages. Introduces `toolIdleTimeoutMs` config option (default 10 minutes) and `CLAUDE_SDK_TOOL_IDLE_TIMEOUT_MS` environment variable.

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
- 04aedad: Weekly dependency bump with semver-safe minor/patch updates across 18 packages. Includes Mastra ecosystem update (1.31-1.48.x → 1.52.1), Claude SDK patch (0.3.200 → 0.3.220), build tool updates (turbo, tsx), and general dependency maintenance (yaml, ws, react, etc.). All changes verified to pass build, test, and type checks.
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

## 0.4.2

### Patch Changes

- Updated dependencies [cc00682]
  - @agentproto/driver-agent-cli@2.0.1

## 0.4.1

### Patch Changes

- 5c99163: Sync docs (README/manifests) with already-shipped requesty preset, catalog-sync, and permissions watch
- Updated dependencies [5c99163]
- Updated dependencies [1411e36]
- Updated dependencies [b16bb83]
- Updated dependencies [a021138]
- Updated dependencies [9fab1ad]
- Updated dependencies [92c1c51]
- Updated dependencies [48c55d5]
  - @agentproto/provider-presets@0.4.1
  - @agentproto/driver-agent-cli@2.0.0

## 0.4.0

### Minor Changes

- 9c2cec0: Add Requesty gateway preset and fix openrouter's double-/v1 base URL bug

### Patch Changes

- Updated dependencies [dd3386d]
- Updated dependencies [9c2cec0]
- Updated dependencies [2f8ba2d]
- Updated dependencies [68d3093]
  - @agentproto/driver-agent-cli@1.2.0
  - @agentproto/provider-presets@0.4.0

## 0.3.1

### Patch Changes

- 9cec8c5: Add structured models.allowed entries to fix gateway model mode binding in VS Code picker
- Updated dependencies [9cec8c5]
- Updated dependencies [8d73291]
  - @agentproto/driver-agent-cli@1.1.0

## 0.3.0

### Minor Changes

- d425044: Add catalog-sourced billing-credential resolver for all adapters

### Patch Changes

- 7b53b8c: Relicense all packages from MIT to Apache-2.0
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

- 81e0292: Add first-party claude-sdk adapter (headless query() over ACP, model + base_url)
- e31c322: Add auth_token option, gateway model-tier pinning, and thinking flag to claude-sdk adapter
- 556b97e: Add Moonshot and OpenRouter gateway presets as AIP-45 modes on claude-sdk
- abb49cf: add DeepSeek gateway preset to provider-presets and adapters

### Patch Changes

- 2532d33: Scrub ambient Anthropic key under gateway base_url; provider-driven bearer auth
- 167b61f: Fix stalled gateway turn hanging forever with idle watchdog in #drive
- 10d1386: Tighten SDK-child stall watchdog default to 90s; correct root-cause docs
- a925b0b: Scrub leaked CLAUDE_CODE_USE_BEDROCK/\_VERTEX (etc.) toggles in gateway mode
- fad8300: Fix claude-sdk idle watchdog false-abort and frozen ring on long thinking turns
- 25358ad: Cast moonshot SDK test fakes at the boundary to fix BetaUsage drift
- 34cfcb5: Document DeepSeek gateway mode across claude-code/claude-sdk adapters
- 2adc163: add shared Anthropic gateway presets and claude-code gateway modes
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
