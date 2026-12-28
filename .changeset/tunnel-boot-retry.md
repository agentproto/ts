---
"@agentproto/runtime": minor
"@agentproto/cli": patch
---

Autostart tunnels now retry transient boot failures (429, 5xx, network errors) with a fast phase of growing, bounded, jittered delays, honouring `Retry-After` when present, then continue indefinitely at a slow capped jittered pace (default every 5 minutes) while the failure stays transient; permanent failures (other 4xx, bad configuration) are not retried. Retry timers are unref'd so they do not keep the process alive, and slow retries do not repeat a log line per attempt. One failing tunnel does not block the others, and `cloudflare-provisioned` boot starts are spaced. A pending retry is visible on the descriptor as `retryAt`/`retryAttempt` while `status` stays `error`, and is cancelled by stop, delete, manual start or shutdown, including in-flight retry and initial boot attempts before any provider process is spawned. `agentproto tunnel status` prints the scheduled retry, and retry logs redact credentials.
