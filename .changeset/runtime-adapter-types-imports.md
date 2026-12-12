---
"@agentproto/runtime": patch
---

Internal: modules that only need the adapter contract types import them from the leaf `http-adapter-types` module instead of `http-server`. No behaviour change.
