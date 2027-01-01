---
"@agentproto/runtime": patch
---

Serve external app blobs as inert data: every file of `GET /apps/:appId/external-blob` is sent with `nosniff` and, except PDF, a sandboxing Content-Security-Policy. Images, audio, video, PDF, text, JSON and CSV are still shown in place; other types, HTML included, are sent as a download.
