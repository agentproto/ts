---
"@agentproto/workflow-runtime": minor
"@agentproto/runtime": minor
---

A `kind: gate` step of a workflow an installed app owns now receives the same host environment as its tool steps, including `AGENTPROTO_APP_DATA_DIR`, merged over the inherited environment of its subprocess. A gate script no longer has to fall back to writing inside the app's code directory. A workflow no app owns runs its gates exactly as before.
