---
"@agentproto/quota": minor
"@agentproto/acp": minor
"@agentproto/runtime": minor
---

Add Antigravity quota and token accounting.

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
