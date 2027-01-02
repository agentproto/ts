---
"@agentproto/sandbox": minor
"@agentproto/sandbox-computer": minor
---

Pass the daemon token through a file: before starting `agentproto serve`, the
shared bootstrap and the `computer` provider write it to `daemon.authToken` in
the box's `config.json` (mode 0600). `@agentproto/sandbox` exports
`daemonAuthConfigCommand` for providers that start the daemon themselves.

`buildServeCommand` from `@agentproto/sandbox-computer` no longer takes a `token`:
the box makes it and the provider reads it from its file.
