---
"@agentproto/harness": minor
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

The agent env filter now also covers the commands a session runs (`sessions.spawn`, `sessions.spawnPty`) and the local sandbox daemon: they inherit the ordinary variables, the worktree session env and the declared env, and no other secret-looking name, following the same `on` / `observe` / `off` setting. The daemon reports, over its authenticated `/daemon/env-status`, how many secret-looking variables its own environment holds (names and the filter mode, never values), and `agentproto doctor` shows that count instead of its own shell's.
