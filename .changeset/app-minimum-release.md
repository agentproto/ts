---
"@agentproto/app": minor
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

An app can declare the oldest agentproto release it runs on: `requires: { agentproto: "2.1.0" }` in APP.md. An older daemon refuses to install it, to update to it or to run it or its workflows, and says to update agentproto; an app that is already installed stays, with its data. `agentproto app pack --entry` copies it to the catalog entry. A daemon built from a checkout counts as the release its pending changes will become, shown by `agentproto --version` and `agentproto daemon status`.
