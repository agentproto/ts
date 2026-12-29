---
"@agentproto/cli": patch
---

When `agentproto install` or a CLI app build is terminated by a signal (commonly SIGKILL / status 137 from the OOM killer), report that the npm/build child was killed, the machine's free memory, and what to run next instead of treating it as an ordinary exit or missing binary. `agentproto app install` now checks the daemon pidfile and per-port process record, so an unreachable daemon that is still starting is reported as starting rather than not running.
