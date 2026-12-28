---
"@agentproto/runtime": minor
"@agentproto/cli": patch
---

Autostart tunnels now retry transient boot failures (429, 5xx, network errors) with growing, bounded, jittered delays, honouring `Retry-After` when present; permanent failures (other 4xx, bad configuration) are not retried. One failing tunnel does not block the others, and `cloudflare-provisioned` boot starts are spaced. A pending retry is visible on the descriptor as `retryAt`/`retryAttempt` while `status` stays `error`, and is cancelled by stop, delete, manual start or shutdown. `agentproto tunnel status` prints the scheduled retry, and retry logs redact credentials.
