---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

Restore stable tunnels by default on daemon boot, adopt a still-running connector process instead of spawning a duplicate, and add `agentproto tunnel start <id-or-name>` (alias `restart`) over `POST /tunnels/:id/start` to restart an existing stopped or errored tunnel in place without creating a new one or changing its stable URL or provider identity.
