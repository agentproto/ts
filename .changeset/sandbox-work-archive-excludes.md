---
"@agentproto/runtime": patch
"@agentproto/sandbox": patch
"@agentproto/sandbox-computer": patch
---

The sandbox work archive leaves the box daemon's own files, at the root of the
box's home, out, and any `app-serve.token`. The box daemon's `config.json` is replaced atomically. A failed
`computer` boot writes its diagnostics to the boot log, no longer into the error.
