# @agentproto/providers-store

## 0.4.25

### Patch Changes

- Updated dependencies [76a6214]
- Updated dependencies [9e39c3f]
- Updated dependencies [0af3623]
- Updated dependencies [4119b17]
- Updated dependencies [ad8f80d]
- Updated dependencies [415e1d1]
- Updated dependencies [95c5305]
  - @agentproto/model-catalog@0.23.0

## 0.4.24

### Patch Changes

- Updated dependencies [ca53b80]
  - @agentproto/model-catalog@0.22.2

## 0.4.23

### Patch Changes

- Updated dependencies [79f2be7]
  - @agentproto/model-catalog@0.22.1

## 0.4.22

### Patch Changes

- Updated dependencies [47e0dfa]
- Updated dependencies [63da4cd]
- Updated dependencies [d49e43b]
  - @agentproto/model-catalog@0.22.0

## 0.4.21

### Patch Changes

- Updated dependencies [14fd16d]
- Updated dependencies [c037e3e]
- Updated dependencies [92c7ad7]
  - @agentproto/model-catalog@0.21.0

## 0.4.20

### Patch Changes

- Updated dependencies [13bf660]
- Updated dependencies [4697000]
  - @agentproto/model-catalog@0.20.0

## 0.4.19

### Patch Changes

- Updated dependencies [1f81d2d]
- Updated dependencies [1de6db6]
  - @agentproto/model-catalog@0.19.1

## 0.4.18

### Patch Changes

- Updated dependencies [47e0e0f]
- Updated dependencies [f14cc9f]
  - @agentproto/model-catalog@0.19.0

## 0.4.17

### Patch Changes

- Updated dependencies [ec159f9]
- Updated dependencies [b5c61ba]
- Updated dependencies [f2a780e]
  - @agentproto/model-catalog@0.18.0

## 0.4.16

### Patch Changes

- Updated dependencies [f6d0d13]
  - @agentproto/model-catalog@0.17.6

## 0.4.15

### Patch Changes

- c64c93a: A daemon started with its own `AGENTPROTO_HOME` (a test daemon, a second install) no longer reads or writes the default `~/.agentproto`. Every state path (sessions, sandbox ledger, workspaces and their `RULES.md`, brain ingestion inputs, config, credentials stores, worktree state, the `~/.agentproto/...` defaults of `memory.root`, `sessions.eventsDir`, `apps.dataRoot`...) now derives from one resolved home (`agentprotoHome()`, exported as `@agentproto/runtime/agentproto-home`). The deliberate sharing of other tools' own config and credentials under the user's home (`~/.claude`, `~/.codex`...) stays read-only and is listed explicitly in the isolation test.
- Updated dependencies [d0dd0df]
  - @agentproto/model-catalog@0.17.5

## 0.4.14

### Patch Changes

- Updated dependencies [af78dae]
  - @agentproto/model-catalog@0.17.4

## 0.4.13

### Patch Changes

- Updated dependencies [a9c5361]
  - @agentproto/model-catalog@0.17.3

## 0.4.12

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [0223ee2]
  - @agentproto/model-catalog@0.17.2

## 0.4.11

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [7b7be14]
- Updated dependencies [d4fc593]
  - @agentproto/model-catalog@0.17.1

## 0.4.10

### Patch Changes

- Updated dependencies [4b307d0]
- Updated dependencies [42ab0c0]
  - @agentproto/model-catalog@0.17.0

## 0.4.9

### Patch Changes

- Updated dependencies [537e9ef]
  - @agentproto/model-catalog@0.16.2

## 0.4.8

### Patch Changes

- Updated dependencies [b84d691]
  - @agentproto/model-catalog@0.16.1

## 0.4.7

### Patch Changes

- Updated dependencies [ed6759b]
- Updated dependencies [9c1faeb]
- Updated dependencies [98a217c]
- Updated dependencies [fdb4d55]
- Updated dependencies [8fe3dd3]
- Updated dependencies [0cf4ee3]
- Updated dependencies [5b792bc]
  - @agentproto/model-catalog@0.16.0

## 0.4.6

### Patch Changes

- Updated dependencies [b24f77a]
- Updated dependencies [97f8867]
  - @agentproto/model-catalog@0.15.3

## 0.4.5

### Patch Changes

- Updated dependencies [5600477]
  - @agentproto/model-catalog@0.15.2

## 0.4.4

### Patch Changes

- Updated dependencies [1c3c800]
  - @agentproto/model-catalog@0.15.1

## 0.4.3

### Patch Changes

- Updated dependencies [2d5f4b9]
- Updated dependencies [1b66f60]
- Updated dependencies [7f8bf00]
- Updated dependencies [1b66f60]
  - @agentproto/model-catalog@0.15.0

## 0.4.2

### Patch Changes

- Updated dependencies [18584b5]
- Updated dependencies [18584b5]
  - @agentproto/model-catalog@0.14.1

## 0.4.1

### Patch Changes

- Updated dependencies [d3ce829]
- Updated dependencies [8d53429]
- Updated dependencies [8d53429]
- Updated dependencies [d3ce829]
  - @agentproto/model-catalog@0.14.0

## 0.4.0

### Minor Changes

- 4191fe7: Finish cold-start install and provider auth setup in one command, and let a
  hot reload rotate or retract keys the store injected earlier.

### Patch Changes

- Updated dependencies [9bf6d95]
- Updated dependencies [e613028]
- Updated dependencies [e613028]
- Updated dependencies [9bf6d95]
  - @agentproto/model-catalog@0.13.2

## 0.3.32

### Patch Changes

- Updated dependencies [bec9df2]
  - @agentproto/model-catalog@0.13.1

## 0.3.31

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [a6f7c8b]
- Updated dependencies [7ed9762]
- Updated dependencies [a6f7c8b]
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/model-catalog@0.13.0

## 0.3.30

### Patch Changes

- Updated dependencies [28a2949]
  - @agentproto/model-catalog@0.12.7

## 0.3.29

### Patch Changes

- Updated dependencies [989828b]
  - @agentproto/model-catalog@0.12.6

## 0.3.28

### Patch Changes

- Updated dependencies [7609bc1]
  - @agentproto/model-catalog@0.12.5

## 0.3.27

### Patch Changes

- Updated dependencies [0c2ea34]
  - @agentproto/model-catalog@0.12.4

## 0.3.26

### Patch Changes

- Updated dependencies [5c1b40d]
- Updated dependencies [120cbbc]
  - @agentproto/model-catalog@0.12.3

## 0.3.25

### Patch Changes

- Updated dependencies [66a2708]
  - @agentproto/model-catalog@0.12.2

## 0.3.24

### Patch Changes

- Updated dependencies [e927cb2]
  - @agentproto/model-catalog@0.12.1

## 0.3.23

### Patch Changes

- Updated dependencies [796e0f3]
- Updated dependencies [a5050a6]
- Updated dependencies [3e46f5a]
- Updated dependencies [7c06811]
  - @agentproto/model-catalog@0.12.0

## 0.3.22

### Patch Changes

- Updated dependencies [5f4f30d]
  - @agentproto/model-catalog@0.11.4

## 0.3.21

### Patch Changes

- Updated dependencies [d2df24b]
  - @agentproto/model-catalog@0.11.3

## 0.3.20

### Patch Changes

- Updated dependencies [d4ac86e]
- Updated dependencies [d000369]
- Updated dependencies [d4ac86e]
  - @agentproto/model-catalog@0.11.2

## 0.3.19

### Patch Changes

- Updated dependencies [fa1bfdd]
- Updated dependencies [68ffab8]
- Updated dependencies [b297612]
  - @agentproto/model-catalog@0.11.1

## 0.3.18

### Patch Changes

- Updated dependencies [ab7970c]
- Updated dependencies [0179144]
- Updated dependencies [65777ee]
  - @agentproto/model-catalog@0.11.0

## 0.3.17

### Patch Changes

- Updated dependencies [c5b9e2b]
  - @agentproto/model-catalog@0.10.3

## 0.3.16

### Patch Changes

- Updated dependencies [2aadecc]
- Updated dependencies [cbb8743]
  - @agentproto/model-catalog@0.10.2

## 0.3.15

### Patch Changes

- Updated dependencies [5aad102]
- Updated dependencies [e3054e1]
  - @agentproto/model-catalog@0.10.1

## 0.3.14

### Patch Changes

- ea6757f: Add OpenCode's two hosted endpoints as first-class billing providers: `opencode-go` (OpenCode Go, the flat subscription, 36 models) and `opencode` (OpenCode Zen, pay-as-you-go, 102 models). Two new catalog-sync generators (`llm:opencode-go`, `llm:opencode-zen`) source both from models.dev and emit `OPENCODE_GO_ROUTES` / `OPENCODE_ZEN_ROUTES`, each with a pruned per-provider snapshot rather than the 4.6 MB whole-ecosystem payload. Prices are used verbatim (models.dev already publishes USD per 1M tokens); zero-priced `-free` variants are kept, and cache multipliers are omitted where the base input price is 0.

  Route tables are keyed `<provider>/<bare-id>` (`opencode-go/glm-5.3`) — opencode's own config spelling, and the same string the runtime derives the billing endpoint from — so `resolveLlmModelRoute` resolves the OpenCode branch ahead of the direct-vendor branch. Neither table is spread into `LLM_PRICING_CATALOG`, so a bare `claude-sonnet-5` keeps meaning direct Anthropic rather than Zen pricing.

  Two Anthropic gateway presets (`opencode-go`, `opencode`) put each endpoint's Anthropic-surface models behind claude-code / claude-sdk — Zen's subset is the whole Claude family. Preset ids deliberately match the catalog route ids, since `resolveAuthSpec` resolves a spawn's base URL by route id. The opencode adapter now offers both endpoints in full in its generated model menu.

  Fixes two spillovers found along the way: `serviceableModelRoutes` no longer reports a spurious direct-vendor route for a self-routed id (`opencode/claude-sonnet-4-6` had picked up `anthropic` via `resolvePricing`'s substring fallback, loosening the money-safety guard and mis-routing the Configuration Lab), and `injectProviderKeysIntoEnv` now visits providers in sorted order so two providers sharing one env name (both OpenCode endpoints read `OPENCODE_API_KEY`) resolve deterministically instead of by `providers.json` write order.

- Updated dependencies [9c31c86]
- Updated dependencies [4ade388]
- Updated dependencies [f89414a]
- Updated dependencies [ea6757f]
- Updated dependencies [c27f0b8]
- Updated dependencies [9c31c86]
  - @agentproto/model-catalog@0.10.0

## 0.3.13

### Patch Changes

- Updated dependencies [bb3342f]
  - @agentproto/model-catalog@0.9.4

## 0.3.12

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [b70149b]
- Updated dependencies [2f37e7b]
  - @agentproto/model-catalog@0.9.3

## 0.3.11

### Patch Changes

- Updated dependencies [692d659]
- Updated dependencies [6bfb633]
  - @agentproto/model-catalog@0.9.2

## 0.3.10

### Patch Changes

- Updated dependencies [139c198]
  - @agentproto/model-catalog@0.9.1

## 0.3.9

### Patch Changes

- Updated dependencies [4b924c9]
- Updated dependencies [008a483]
- Updated dependencies [3496977]
- Updated dependencies [008a483]
- Updated dependencies [f0c51a7]
- Updated dependencies [001a2a0]
- Updated dependencies [5dcc733]
  - @agentproto/model-catalog@0.9.0

## 0.3.8

### Patch Changes

- Updated dependencies [95f7b5e]
- Updated dependencies [e826a4a]
- Updated dependencies [1fd4a15]
  - @agentproto/model-catalog@0.8.5

## 0.3.7

### Patch Changes

- Updated dependencies [7b28edf]
- Updated dependencies [e8d39e8]
  - @agentproto/model-catalog@0.8.4

## 0.3.6

### Patch Changes

- Updated dependencies [415044d]
  - @agentproto/model-catalog@0.8.3

## 0.3.5

### Patch Changes

- Updated dependencies [2b58616]
- Updated dependencies [6e1fcf3]
  - @agentproto/model-catalog@0.8.2

## 0.3.4

### Patch Changes

- Updated dependencies [4b6bbe6]
  - @agentproto/model-catalog@0.8.1

## 0.3.3

### Patch Changes

- Updated dependencies [c825a12]
- Updated dependencies [980276e]
  - @agentproto/model-catalog@0.8.0

## 0.3.2

### Patch Changes

- Updated dependencies [358af0e]
- Updated dependencies [f1484a4]
- Updated dependencies [0f10338]
- Updated dependencies [ec5f64f]
- Updated dependencies [1ea7682]
- Updated dependencies [42f1217]
  - @agentproto/model-catalog@0.7.0

## 0.3.1

### Patch Changes

- Updated dependencies [9e30ad2]
  - @agentproto/model-catalog@0.6.0

## 0.3.0

### Minor Changes

- 719771e: Inject provider-key env aliases (google → GOOGLE_API_KEY) at serve boot

### Patch Changes

- Updated dependencies [719771e]
- Updated dependencies [9c2cec0]
  - @agentproto/model-catalog@0.5.0

## 0.2.1

### Patch Changes

- Updated dependencies [b531fd1]
  - @agentproto/model-catalog@0.4.0

## 0.2.0

### Minor Changes

- 8e7353a: Extract providers-store into a leaf package; fix llm-endpoint boot to inject stored provider keys

### Patch Changes

- Updated dependencies [1bdc055]
- Updated dependencies [afbf5c4]
- Updated dependencies [7b53b8c]
- Updated dependencies [d425044]
- Updated dependencies [d924e95]
  - @agentproto/model-catalog@0.3.0
