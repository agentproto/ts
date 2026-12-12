---
"@agentproto/runtime": patch
---

Command guard: cap recursion when another wrapper on PATH re-runs the guard.

Every run of the shim now hands `AGENTPROTO_COMMAND_GUARD_DEPTH` + 1 to its child, for light and heavy commands and in `off` mode too. Past `COMMAND_GUARD_DEFAULT_MAX_DEPTH` (32, override `AGENTPROTO_COMMAND_GUARD_MAX_DEPTH`) the shim refuses with exit 126 and names the wrapper, instead of spawning. Before this, a wrapper placed between the guard and the real binary that called the guard again (and ignored `AGENTPROTO_COMMAND_GUARD_ADMITTED`, which light commands never set) looped one process per hop until the host ran out of pids.
