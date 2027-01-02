---
"@agentproto/sandbox-gaara": minor
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

Add Gaara as a sandbox provider (`provider: "gaara"`, `GAARA_API_KEY`): boot, exec, binary-safe files, exposed ports, pause/reconnect, probe and teardown. The public address of a new VM can answer 404 for about 3 minutes, so a first boot can take that long.
