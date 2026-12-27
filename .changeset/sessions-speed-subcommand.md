---
"@agentproto/cli": minor
---

New subcommand `agentproto sessions speed <id-or-name> [--json]`: one session's measured throughput, on its own.

The `speed:` line is the one `sessions show` prints — tokens per second of generation overall, in text and in reasoning, each with the coverage that says how much of the matching token count it was measured over, plus the share of turn time spent generating (the rest is tools and waiting). Below it, `walls:` gives the wall time each rate was measured against, `output:` the output tokens (and how many of them were reasoning) and the turn count, `time:` the time spent inside turns and the tool calls made — the volumes that turn a rate into a duration.

Read-only, and the same projection the `session_usage` tool reports, so the two can never disagree: the CLI adds no rate math of its own. A category the daemon did not measure reads `n.d.` and is left out of the volume lines, never shown as `0`.
