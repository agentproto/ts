---
"@agentproto/cli": patch
---

The CLI reads the home's `runtime.json` through the same function that decides where the daemon keeps its state, so the file it reads follows `AGENTPROTO_HOME` exactly as the daemon does.
