---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

The throughput a session measures is now visible from the command line, and `GET /sessions` serves it.

`agentproto sessions` gains an `OUT/S` column — the measured generation rate, in tokens per second — shown only when some row actually carries one, so a daemon that never timed a turn prints exactly what it printed before. `agentproto sessions show <id>` gains a `speed:` line (generation, text and reasoning rates with each rate's coverage, plus the share of turn time spent generating) and a `measured:` line with the wall time behind each rate; the line reads `n.d.` where a category was not measured, never `0`. `agentproto sessions --stats` reports the same rate per session row, again only when something was timed. `agentproto usage rollup` appends the window's three rates and their coverage to every bucket line (total, by profile, by model, by harness, by type), reading `n.d.` for a rate the window could not measure.

New subcommand `agentproto sessions speed <id-or-name> [--json]`: read-only, it prints just that — tokens per second of generation, text and reasoning, the wall time behind them, and the coverage of each rate — from the same projection `session_usage` reports, so the two can never disagree.

Under it, `GET /sessions` (and a `?fields=speed` allowlist) now carries the derived `speed` block on each row, like the `session_list` MCP tool already did; it is omitted for a session with no timing counters. The CLI adds no rate math of its own: it formats what the daemon derived.
