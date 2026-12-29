# @agentproto/llm-endpoint

## 1.0.24

### Patch Changes

- Updated dependencies [02533bd]
- Updated dependencies [912dc41]
- Updated dependencies [86a79f0]
- Updated dependencies [657d209]
- Updated dependencies [10551af]
- Updated dependencies [ecc7b39]
- Updated dependencies [e27cbea]
- Updated dependencies [e27cbea]
  - @agentproto/auth@2.4.0
  - @agentproto/batch@0.3.1
  - @agentproto/providers-store@0.4.24

## 1.0.23

### Patch Changes

- Updated dependencies [fae136d]
- Updated dependencies [16ee026]
  - @agentproto/auth@2.3.1
  - @agentproto/providers-store@0.4.23

## 1.0.22

### Patch Changes

- Updated dependencies [0a15f7c]
- Updated dependencies [8c234b5]
- Updated dependencies [209fea0]
  - @agentproto/auth@2.3.0

## 1.0.21

### Patch Changes

- Updated dependencies [a5387e7]
  - @agentproto/auth@2.2.2
  - @agentproto/providers-store@0.4.22

## 1.0.20

### Patch Changes

- Updated dependencies [15775c0]
  - @agentproto/auth@2.2.1
  - @agentproto/providers-store@0.4.21

## 1.0.19

### Patch Changes

- @agentproto/providers-store@0.4.20

## 1.0.18

### Patch Changes

- Updated dependencies [10f3c9c]
  - @agentproto/auth@2.2.0
  - @agentproto/providers-store@0.4.19

## 1.0.17

### Patch Changes

- c4c2842: Move the runtime HTTP transport modules into an `http/` folder; imports updated, no behaviour change.
- 2389830: Add native text batch drivers for OpenAI, Gemini, and Mistral with job polling, cancellation, and per-item results. Support OpenAI output-file retention, Gemini and Mistral inline or file input, and configurable Mistral job timeouts.

  Document which routes the inference endpoint serves through its local queue and where to find the native drivers.

- f14cc9f: Expose batch capabilities, versioned references, normalized status, and per-item structured output errors. Add native batch metadata and usage pricing to the model catalog. Store inference endpoint batch records in the shared batch registry with fallback reads for existing records.
- Updated dependencies [2389830]
- Updated dependencies [f14cc9f]
  - @agentproto/batch@0.3.0
  - @agentproto/providers-store@0.4.18

## 1.0.16

### Patch Changes

- 50bf215: The proxy's entry file is split into modules by section, and the JSON it reads at its edges (request bodies, upstream responses and stream events) is now parsed into a zod-checked object instead of `any`. Public exports are unchanged. A body that is valid JSON but not an object now gets the 400 message "Request body must be a JSON object", and pack tool filters that empty the tool list on a provider with a tool cap no longer throw.
  - @agentproto/providers-store@0.4.17

## 1.0.15

### Patch Changes

- @agentproto/providers-store@0.4.16

## 1.0.14

### Patch Changes

- c64c93a: A daemon started with its own `AGENTPROTO_HOME` (a test daemon, a second install) no longer reads or writes the default `~/.agentproto`. Every state path (sessions, sandbox ledger, workspaces and their `RULES.md`, brain ingestion inputs, config, credentials stores, worktree state, the `~/.agentproto/...` defaults of `memory.root`, `sessions.eventsDir`, `apps.dataRoot`...) now derives from one resolved home (`agentprotoHome()`, exported as `@agentproto/runtime/agentproto-home`). The deliberate sharing of other tools' own config and credentials under the user's home (`~/.claude`, `~/.codex`...) stays read-only and is listed explicitly in the isolation test.
- Updated dependencies [c64c93a]
  - @agentproto/auth@2.1.4
  - @agentproto/providers-store@0.4.15

## 1.0.13

### Patch Changes

- @agentproto/providers-store@0.4.14

## 1.0.12

### Patch Changes

- @agentproto/providers-store@0.4.13

## 1.0.11

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [0223ee2]
- Updated dependencies [b609447]
  - @agentproto/auth@2.1.3
  - @agentproto/batch@0.2.5
  - @agentproto/providers-store@0.4.12

## 1.0.10

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [d4fc593]
  - @agentproto/auth@2.1.2
  - @agentproto/batch@0.2.4
  - @agentproto/providers-store@0.4.11

## 1.0.9

### Patch Changes

- 4b307d0: use neutral names in comments, docs, examples and tests
- Updated dependencies [4b307d0]
  - @agentproto/auth@2.1.1
  - @agentproto/providers-store@0.4.10

## 1.0.8

### Patch Changes

- Updated dependencies [f4a1f64]
  - @agentproto/auth@2.1.0

## 1.0.7

### Patch Changes

- @agentproto/providers-store@0.4.9

## 1.0.6

### Patch Changes

- @agentproto/providers-store@0.4.8

## 1.0.5

### Patch Changes

- Updated dependencies [5b792bc]
  - @agentproto/auth@2.0.0
  - @agentproto/providers-store@0.4.7
  - @agentproto/batch@0.2.3

## 1.0.4

### Patch Changes

- @agentproto/providers-store@0.4.6

## 1.0.3

### Patch Changes

- Updated dependencies [f69f42b]
  - @agentproto/auth@1.5.0
  - @agentproto/providers-store@0.4.5

## 1.0.2

### Patch Changes

- @agentproto/providers-store@0.4.4

## 1.0.1

### Patch Changes

- @agentproto/providers-store@0.4.3

## 1.0.0

### Major Changes

- e301b84: Remove the pre-AIP-70 leftovers: deprecated `SPEC_NAME` exports, the `definePack`/`Pack` model-routing aliases, the runtime re-exports of symbols owned by extracted packages, and the `inference-endpoint` compatibility bin. Import those symbols from their owning packages and use `defineRoutingPack`/`RoutingPack` for model-routing packs.
- e301b84: Remove the pre-AIP-70 aliases (`SPEC_NAME` exports, `definePack`/`Pack`, runtime re-exports, the duplicate `llm-endpoint` bin) and centralize the Anthropic unified rate-limit parser in `@agentproto/quota`. The CLI `review verify` path and the runtime review ledger and compose paths now treat `agentproto-pack-digest/v1` and `review.pack-digest/v1` as the same digest recipe, so attestations written with either tag compare correctly.

### Patch Changes

- @agentproto/providers-store@0.4.2

## 0.12.0

### Minor Changes

- 97a0074: Rename three packages to their AIP-70 names: `@agentproto/llm-endpoint` to `@agentproto/inference-endpoint` (AIP-61), `@agentproto/app-kit` to `@agentproto/app` (AIP-53) and `@agentproto/mastra` to `@agentproto/bridge` (AIP-52). The old names stay as deprecated re-export shims with the same exports, and every workspace dependency, import, test and doc points at the new names.
- 97a0074: Complete the AIP-52/AIP-53/AIP-61 batch renames: add the canonical `@agentproto/bridge`, `@agentproto/app` and `@agentproto/inference-endpoint` packages (moved from `mastra`, `app-kit` and `llm-endpoint`), keep the old names as deprecated re-export shims, and repoint every workspace dependency, import, test and doc at the new names.

  This complements the changeset already in the PR (`.changeset/aip70-p3-batch7b-renames.md`); the two are merged by changesets so each package is bumped at most once.

### Patch Changes

- 8d8c10c: Release and doc hygiene after the AIP-70 renames: fix remaining old package
  names and dead paths, add the missing harness and doctype READMEs, document
  the `inference-endpoint` command alongside its `llm-endpoint` alias, and
  classify the AIP-70 rename shims as archived in STATUS.md.
- Updated dependencies [d3dd524]
- Updated dependencies [5ab8114]
- Updated dependencies [5ab8114]
  - @agentproto/auth@1.4.0
  - @agentproto/providers-store@0.4.1

## 0.11.15

### Patch Changes

- Updated dependencies [4191fe7]
  - @agentproto/providers-store@0.4.0

## 0.11.14

### Patch Changes

- @agentproto/providers-store@0.3.32

## 0.11.13

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/auth@1.3.1
  - @agentproto/batch@0.2.3
  - @agentproto/providers-store@0.3.31

## 0.11.12

### Patch Changes

- @agentproto/providers-store@0.3.30

## 0.11.11

### Patch Changes

- Updated dependencies [98cce09]
- Updated dependencies [98cce09]
  - @agentproto/auth@1.3.0
  - @agentproto/providers-store@0.3.29

## 0.11.10

### Patch Changes

- @agentproto/providers-store@0.3.28

## 0.11.9

### Patch Changes

- @agentproto/providers-store@0.3.27

## 0.11.8

### Patch Changes

- Updated dependencies [00fed67]
- Updated dependencies [c982376]
- Updated dependencies [00fed67]
  - @agentproto/auth@1.2.0
  - @agentproto/providers-store@0.3.26

## 0.11.7

### Patch Changes

- @agentproto/providers-store@0.3.25

## 0.11.6

### Patch Changes

- @agentproto/providers-store@0.3.24

## 0.11.5

### Patch Changes

- @agentproto/providers-store@0.3.23

## 0.11.4

### Patch Changes

- @agentproto/providers-store@0.3.22

## 0.11.3

### Patch Changes

- Updated dependencies [91d29b3]
  - @agentproto/auth@1.1.2

## 0.11.2

### Patch Changes

- 88f2836: Weekly minor/patch dependency bumps across workspaces (@modelcontextprotocol/sdk 1.30.0 → 1.30.1, @anthropic-ai/claude-agent-sdk 0.3.282 → 0.3.283, turbo 2.10.12 → 2.11.5, @tauri-apps/* 2.12, @tanstack/react-query 5.104, e2b 2.51, @earendil-works/pi-tui 0.87, tsx 4.23.15, @types/vscode 1.138).
  - @agentproto/auth@1.1.1

## 0.11.1

### Patch Changes

- @agentproto/providers-store@0.3.21

## 0.11.0

### Minor Changes

- 21a117c: Add session inference-binding (agent_start.inference) with harness fit-check, relocate pi models sync into llm-endpoint

### Patch Changes

- @agentproto/providers-store@0.3.20

## 0.10.0

### Minor Changes

- 3619a5f: Device inference over pair/v2: a controller can address a paired host's local models transparently as `<endpointId>@<device>` (e.g. `ollama@work-mac/llama3.1:8b`), routed over the paired E2E channel with no open inbound port. Includes the opt-in `features.deviceInferenceShare` flag + `agentproto devices share-inference on|off` (gated by host-scoped pairings via a daemon-injected `x-agentproto-host-scope` header), the streaming `POST /devices/:id/exec-stream/<subpath>` relay, corporate-proxy support (`HTTPS_PROXY`/`NO_PROXY`) for rendezvous dials, and a `doctor` rendezvous reachability step.

## 0.9.0

### Minor Changes

- bc332e1: Merge top-level `system`/`instructions` and any non-leading `system`/`developer` messages into a single leading system message in both the Anthropic→OpenAI adapter and the Responses→ChatCompletions translator, preventing strict chat templates from rejecting mid-conversation system messages. Adds upstream error-status logging to the proxy and exports `adaptAnthropicToOpenAI` / `translateInputToMessages` for testing.
- 78018d1: Add runtime connectors (LM Studio, Ollama, vLLM, llama-server, openai-compatible fallback) for probing/listing local inference endpoints, a new optional `connector` field on named endpoint config, and new `agentproto llm endpoints add/remove/detect/sync-pi` verbs plus an onboarding detect action.

### Patch Changes

- @agentproto/providers-store@0.3.19

## 0.8.0

### Minor Changes

- 58e0da5: Publish `@agentproto/llm-endpoint` to npm: drop `private: true` and rewrite the README section documenting the OAuth/credentials handling contract.

### Patch Changes

- Updated dependencies [4612eda]
  - @agentproto/auth@1.1.0
  - @agentproto/providers-store@0.3.18

## 0.7.2

### Patch Changes

- @agentproto/providers-store@0.3.17

## 0.7.1

### Patch Changes

- @agentproto/providers-store@0.3.16

## 0.7.0

### Minor Changes

- b04da9f: Add self-hosted "forge" provider for OpenAI-compatible fine-tune servers

### Patch Changes

- @agentproto/providers-store@0.3.15

## 0.6.2

### Patch Changes

- c27f0b8: Weekly minor/patch dependency bumps across workspaces (zod, @mastra/*, react, yaml, claude-agent-sdk, etc.).
- Updated dependencies [bced1de]
- Updated dependencies [ea6757f]
- Updated dependencies [c27f0b8]
  - @agentproto/auth@1.0.3
  - @agentproto/providers-store@0.3.14
  - @agentproto/batch@0.2.2

## 0.6.1

### Patch Changes

- @agentproto/providers-store@0.3.13

## 0.6.0

### Minor Changes

- d91fc8d: Surface verified context window and max output token limits in model list responses

### Patch Changes

- 0430a17: Expose idle timeout override for slow-but-healthy gateway models, and add GLM 5.3 Flash routing through @llm-endpoint.
- Updated dependencies [2f37e7b]
  - @agentproto/auth@1.0.2
  - @agentproto/batch@0.2.1
  - @agentproto/providers-store@0.3.12

## 0.5.11

### Patch Changes

- @agentproto/providers-store@0.3.11
- @agentproto/auth@1.0.1
- @agentproto/batch@0.2.0

## 0.5.10

### Patch Changes

- Updated dependencies [4fb28be]
  - @agentproto/batch@0.2.0

## 0.5.9

### Patch Changes

- @agentproto/providers-store@0.3.10

## 0.5.8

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

- Updated dependencies [7a96351]
- Updated dependencies [f0c51a7]
  - @agentproto/auth@1.0.1
  - @agentproto/providers-store@0.3.9

## 0.5.7

### Patch Changes

- @agentproto/providers-store@0.3.8

## 0.5.6

### Patch Changes

- @agentproto/providers-store@0.3.7

## 0.5.5

### Patch Changes

- cbe05f9: Fix credential shape detection for Anthropic OAuth Access Tokens (OATs). When resolving env-key credentials without a mapped auth profile, the resolver now classifies tokens by shape — Anthropic OATs (`sk-ant-oat*`) get method:"oauth-bearer" instead of the hardcoded "api-key" — so `buildUpstreamAuthHeaders` emits `Authorization: Bearer` instead of `x-api-key`. Anthropic hard-rejects OATs sent as x-api-key ("invalid x-api-key"), and the runtime's billing-auth resolver injects subscription OATs into ANTHROPIC_API_KEY for certain adapters (e.g. pi) with no authSubscription override.

## 0.5.4

### Patch Changes

- @agentproto/providers-store@0.3.6

## 0.5.3

### Patch Changes

- e68c999: Weekly minor/patch dependency bump (w33). Fixes `TUI` class → `TuiMainScreen` rename from `@earendil-works/pi-tui` 0.84.1.
  - @agentproto/providers-store@0.3.5

## 0.5.2

### Patch Changes

- @agentproto/providers-store@0.3.4

## 0.5.1

### Patch Changes

- e7ab81a: Expose Kimi K3 model across adapters and llm-endpoint library. Adds direct moonshot routes and llm-endpoint proxy variants for unified model routing.
- c1399f3: Weekly dependency update: bump @modelcontextprotocol/sdk, @mastra/core and ecosystem packages, turbo, tsx, and React types to latest patch/minor versions within semver constraints.
  - @agentproto/providers-store@0.3.3

## 0.5.0

### Minor Changes

- 852dfd4: Add Anthropic-style format feature and curated coding pack. Enables any pack to be relabeled on-the-fly with opaque `claude-<family>-<sha>` IDs for Anthropic-only clients without impersonating real Claude models. Introduces codingPack with production-grade models via OpenRouter (GPT-5.5, Claude Opus 4.8, Deepseek v4, Claude Sonnet 5, GLM 5.2, Minimax m3). Feature is opt-in via `X-Proxy-Format: anthropic` header or `?format=anthropic` query param.
- 6c1c6e3: Add hot-reload functionality for local model packs (packs.local.json). The llm-endpoint proxy now validates pack configurations and exposes a POST /v1/packs/reload endpoint for live reloading without a restart. The VS Code extension gains a "Reload Local Router Packs" command with tree-view integration and field-scoped error feedback.
- 924cbf6: Add upstream credential linking and live testing:
  - **@agentproto/llm-endpoint**: New API for per-upstream credential status (describeUpstreamStatus, collectUpstreamStatuses, testUpstream) and HTTP routes (GET /v1/upstreams, POST /v1/upstreams/:provider/test).
  - **@agentproto/runtime**: New llm-endpoint-links-store for persisting upstream→profile links to ~/.agentproto/llm-endpoint-links.json, and new MCP tools (llm_endpoint_set_upstream_link, llm_endpoint_list_links).
  - **agentproto-vscode**: New "Upstreams" tree grouping with inline test and link actions, profile picker QuickPick, and pending-restart annotations when persisted links haven't been applied yet.

  Users can now map LLM provider upstreams to named auth-profiles (instead of bare env keys), manage those links via MCP, and test them live to verify credentials resolve correctly.

### Patch Changes

- 04aedad: Weekly dependency bump with semver-safe minor/patch updates across 18 packages. Includes Mastra ecosystem update (1.31-1.48.x → 1.52.1), Claude SDK patch (0.3.200 → 0.3.220), build tool updates (turbo, tsx), and general dependency maintenance (yaml, ws, react, etc.). All changes verified to pass build, test, and type checks.
- Updated dependencies [8367648]
- Updated dependencies [6ff42b4]
- Updated dependencies [645279d]
- Updated dependencies [f3f5e82]
- Updated dependencies [655b4b6]
  - @agentproto/auth@1.0.0
  - @agentproto/providers-store@0.3.2

## 0.4.0

### Minor Changes

- a7599f4: Add inbound + edge/WAF access gates and fix /v1 pack-path normalization

### Patch Changes

- @agentproto/providers-store@0.3.1

## 0.3.0

### Minor Changes

- d4187ca: Route requesty through the llm-endpoint proxy with a committed transparent pack
- e4a5527: Replay a turn once when a stripped-thinking provider returns an empty turn

### Patch Changes

- Updated dependencies [719771e]
  - @agentproto/providers-store@0.3.0

## 0.2.1

### Patch Changes

- @agentproto/providers-store@0.2.1

## 0.2.0

### Minor Changes

- e72a250: Add pack-based model registry, tool-control headers, and local config support
- 4fce66e: Add pack registry, tool-header wildcard filtering, and vscode VSIX packaging script
- f869759: Add Responses API facade, transparent chat/completions surface, and direct OpenAI provider

### Patch Changes

- dc24713: Export trimTools and ToolTrimOptions from index for testability
- Updated dependencies [8e7353a]
  - @agentproto/providers-store@0.2.0

## 0.1.0

### Minor Changes

- 363c944: Add @agentproto/llm-endpoint as a proper workspace package with exportable start()/server
