---
"@agentproto/acp": patch
---

Tunnel server: stream `multipart/x-mixed-replace` responses (the live MJPEG feed of a session's browser tab) like SSE, instead of buffering them until the 30 s forward timeout cut the feed. Over a pairing (`agentproto.cloud/d/<id>/`) the live view now delivers frames as they are produced.
