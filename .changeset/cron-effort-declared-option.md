---
"@agentproto/cli": patch
---

A session started with an `effort` (a cron job, `agentproto run --effort`) now applies it through the option the harness declares: `effort`, or `reasoning_effort` for codex. Before, codex spawns failed with `unknown_option at config.options.effort`.
