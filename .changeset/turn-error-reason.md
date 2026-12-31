---
"@agentproto/runtime": minor
---

Turn-end errors now say why wherever a person or parent reads them: the `session:turn-end` event, the `session:turn-retry` not-retrying notice, the derived session outcome and parent `[child-done]`/`[child-crashed]`/follow notices carry a short redacted `{ kind, message }` detail (`quota`, `authentication`, `network`, `model` or `unknown`), with an explicit "the harness gave no reason" fallback when the adapter reported no message. Credentials, authorization headers and query-bearing URLs are stripped, and ordinary retry decisions are unchanged.
