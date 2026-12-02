---
"@agentproto/runtime": patch
---

A malformed global webhook secret (`AGENTPROTO_NOTIFY_SECRET`, `~/.agentproto/notify.json` or the `globalSecret` option) no longer makes the session-event notifier throw: the global target is skipped with a warning (never posted unsigned), and per-session targets are still delivered.
