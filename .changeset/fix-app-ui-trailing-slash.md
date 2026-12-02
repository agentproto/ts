---
"@agentproto/runtime": patch
---

Fix standalone app tool calls from `/apps/<id>/ui/` by resolving them to the app's tool endpoint while preserving a reverse proxy or paired tunnel prefix.
