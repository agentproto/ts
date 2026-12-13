---
"@agentproto/apps": patch
"@agentproto/runtime": patch
---

Group the runtime's review and git modules into `review/` and `git/` folders. Pure move: no behaviour change, no shim at the old paths; the review panel and the internal scripts follow the new import paths.
