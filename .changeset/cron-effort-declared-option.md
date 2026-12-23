---
"@agentproto/cli": patch
---

A session started with an `effort` (a cron job, `agentproto run --effort`) now applies it through the option the harness declares: `effort`, or `reasoning_effort` for codex. Before, codex spawns failed with `unknown_option at config.options.effort`. Levels the declared option's enum does not know (e.g. `max`/`ultracode` on pi) now fold onto the closest declared level, and an explicit effort on a harness with no effort axis fails with a clear error instead of being silently ignored.
