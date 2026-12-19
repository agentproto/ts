---
"@agentproto/acp": patch
"@agentproto/cli": patch
---

The tunnel server can report one entry per forwarded HTTP request (`onHttpLog`: method, path without query string, status, response bytes, duration, and whether it ended early), and the daemon writes it as one `[tunnel-http]` log line. It makes a dropped or slow pairing channel observable instead of guessed. No headers, query string or body are ever included.
