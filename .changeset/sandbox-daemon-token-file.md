---
"@agentproto/sandbox": minor
"@agentproto/sandbox-computer": patch
---

Pass the daemon token through a file: before starting `agentproto serve`, the
shared bootstrap and the `computer` provider write it to `daemon.authToken` in
the box's `config.json` (mode 0600). `@agentproto/sandbox` exports
`daemonAuthConfigCommand` for providers that start the daemon themselves.
