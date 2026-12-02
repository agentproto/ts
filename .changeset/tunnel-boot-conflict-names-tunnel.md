---
"@agentproto/runtime": patch
---

The hostname-conflict error of the tunnel registry now names the tunnel in the way by name as well as id, so when two autostart tunnels collide at boot the second one shows `error` with the first one's name.
