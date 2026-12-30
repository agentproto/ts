---
"@agentproto/cli": patch
"@agentproto/runtime": patch
"@agentproto/sandbox": patch
---

Publishing a local app no longer reports an address that does not answer.

- `agentproto app serve` inside an E2B sandbox prints its `https://<port>-<sandboxId>.e2b.app/` address. On the default loopback bind, E2B publishes the page but tool calls are refused there, so it also prints the command with `--host 0.0.0.0` and where the access token is. The default bind is unchanged.
- A quick tunnel is `active` only once its public URL has answered an HTTP request. A URL not answering within 40 s comes back `starting` and turns `active` when it does, or `error` after 10 more minutes. `remote_status` says `pending` meanwhile.
