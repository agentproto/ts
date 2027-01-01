---
"@agentproto/runtime": patch
---

Relayed replay and recording videos are served as `video/<subtype>` or `application/octet-stream`, and relayed live, replay and recording responses carry `Content-Security-Policy: sandbox`.
