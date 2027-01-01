---
"@agentproto/runtime": patch
---

Relayed replay and recording videos are served as `video/<subtype>` or `application/octet-stream`, with `Content-Security-Policy: sandbox allow-same-origin`. The relayed live stream carries `Content-Security-Policy: sandbox`.
