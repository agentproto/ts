---
"@agentproto/runtime": patch
---

Allow session exports to return a raw Markdown response with `?raw=1`. Invalid export formats return HTTP 400 with `invalid_format`.
