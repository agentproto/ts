---
"@agentproto/cli": patch
"@agentproto/runtime": patch
---

Publishing a local app no longer reports an address that does not answer.

- `agentproto app serve` inside an E2B sandbox prints how to reach it from outside: the `https://<port>-<sandboxId>.e2b.app/` address, the command with `--host 0.0.0.0` and where the access token is. The default bind stays loopback.
- A quick tunnel is `active` only once its public URL has answered an HTTP request. If nothing answers within 60 s, the creation fails and `cloudflared` is stopped.
