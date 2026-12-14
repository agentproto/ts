# @agentproto/quota

## 0.6.0

### Minor Changes

- 47e0e0f: Add a Mistral quota reader: `quota status` now reports the monthly coding-agent and API budgets (`vibe-month`, `api-month`) of Mistral API-key profiles from the billing budget endpoint, with the amount used, the cap, the currency and the reset date. Refresh the Mistral model list and prices: add the models now served (including `mistral-large-4-0`, `zai-glm-5-4`, `zai-glm-5-3-flash`, `deepseek-v4-1-flash-1017` and the Voxtral transcribe and text-to-speech 3 models) and drop the ids Mistral no longer lists. Mistral prices now come from the public La Plateforme price list (OpenRouter only for ids it does not carry), every alias is priced as the model it bills as, and the models served under the Vibe budget carry `subscriptionIncluded: ["mistral-vibe"]`. The retired Devstral placeholder rows are gone. The `mistral-vibe` harness now declares the models Vibe's own catalog offers (read by catalog-sync from `/v1/model-catalog?surface=vibe-code`, with their list price and cost relative to Mistral Large 4) instead of a hand-written list. A bare model id the catalog does not know yet is now accepted by a profile's allow-list when the requested route is the profile's own endpoint, so a model newer than the running build no longer needs a vendor prefix.

## 0.5.0

### Minor Changes

- 19030aa: Add Antigravity quota and token accounting.

  `@agentproto/quota` gains `createAntigravityQuotaReader`, a never-throw
  `QuotaReader` for `endpoint: "google"` profiles that parses the Antigravity
  CLI's `usage --json` surface. It maps both independent quota groups
  (Gemini models and the Claude/GPT models) with their five-hour and weekly
  buckets to distinct windows (`gemini-models-5h`, `claude-and-gpt-models-weekly`,
  …), and omits a `1970-01-01` reset as "no reset scheduled" instead of exposing
  a reset that already happened. A tab-separated text fallback keeps it working
  if the structured shape moves; every failure goes through `reportFailure`
  (`credential_missing`, `provider_unreachable`, `no_usable_figures`).

  `@agentproto/acp` now reads the non-standard `usage` block a `session/prompt`
  response can carry (Antigravity's `agy acp`: `inputTokens`, `outputTokens`,
  `cachedReadTokens`, `cachedWriteTokens`, `thoughtTokens`). Because those
  figures are per turn, it sums them per session and publishes the running total
  as a `usage_update` before the turn-end; in-band `usage_update` notifications
  also carry the cache/reasoning split when an agent reports it.

  `@agentproto/runtime` mirrors the new cache-read/cache-write/reasoning token
  fields onto the session descriptor and into the durable `usage_snapshot`, so
  `deriveSessionUsage` prices them (cache read at the catalog multiplier) and
  `agentproto usage rollup` reports real token counts and cost instead of
  `source: "none"`. It also registers the Antigravity quota reader in
  `createQuotaReaderRegistry`, spawning `agy usage --json` with a bounded
  timeout and reporting a typed failure when the CLI is missing or not logged in.

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.

## 0.4.1

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).

## 0.4.0

### Minor Changes

- f4a1f64: Use two ChatGPT/Codex subscriptions (one per workspace), the same way two Claude profiles work. A Codex profile (`source: "codex"`) can now carry `codexHome`, the directory holding its own `auth.json`, and a `workspace` pin (`subaccount: { kind: "workspace", id }`, the login's account id). A ChatGPT login is bound to one workspace, so use one home per workspace: `CODEX_HOME=<dir> codex login`, then `agentproto auth profile create codex-solo openai --method oauth-bearer --source codex --codex-home <dir> --subaccount workspace:<account id>`.

  - Spawn: the home becomes the session's `CODEX_HOME` (also for a confined session and after a resume); the login in it, and its workspace against the pin, are checked before the spawn, fail-loud. A profile without these fields behaves exactly as before.
  - `auth reauth`, `auth discover` / `auth profile import`, the box-login bridge and `auth_profile_create` / `auth_profile_update` / `auth_profile_list` (which lists the workspace titles of the login, never a token) all follow the profile's home.
  - `quota_status` now reads Codex subscriptions: the 5 h and 7 d windows from the ChatGPT usage endpoint (`probe` basis, undocumented response, parsed defensively).

## 0.3.0

### Minor Changes

- 7811321: `quota_status` now reads Anthropic subscription profiles (`anthropic` / `oauth-bearer`) instead of answering `no_reader`. A new `createAnthropicOAuthQuotaReader` sends one `max_tokens: 1` Messages request with the profile's keychain OAuth token and turns the `anthropic-ratelimit-unified-<window>-utilization` / `-reset` reply headers into windows (`5h`, `7d`, any per-model id the provider sends) with `remainingPct` and `resetsAt`; a window the provider omits is absent, never zero. Basis is `probe`. Failures are explicit instead of `reader_returned_nothing`: `credential_missing`, `credential_rejected`, `rate_limited`, `provider_unreachable`, carried by the new optional `QuotaReadContext.reportFailure`; messages cite the keychain key name, never the token.

## 0.2.0

### Minor Changes

- e301b84: Remove the pre-AIP-70 aliases (`SPEC_NAME` exports, `definePack`/`Pack`, runtime re-exports, the duplicate `llm-endpoint` bin) and centralize the Anthropic unified rate-limit parser in `@agentproto/quota`. The CLI `review verify` path and the runtime review ledger and compose paths now treat `agentproto-pack-digest/v1` and `review.pack-digest/v1` as the same digest recipe, so attestations written with either tag compare correctly.
- e301b84: Move the Anthropic unified rate-limit header parser into `@agentproto/quota` and have the runtime remaining-quota reader use it. The CLI now imports the sentinel view type from `@agentproto/sentinel` instead of the runtime re-export.

## 0.1.0

### Minor Changes

- 449ab6f: Move the AIP-67 quota API to the new `@agentproto/quota` package. `@agentproto/model-intel` keeps `diffCatalog` and re-exports the quota API as deprecated aliases; `@agentproto/runtime` imports quota symbols from `@agentproto/quota`.
