---
"@agentproto/sandbox-e2b": minor
"@agentproto/sandbox": minor
"@agentproto/runtime": minor
---

E2B boxes accept `config.network.exposeLocalhostPorts` (forwarded to `Sandbox.create`), start the in-box daemon with a generated bearer auth token stored in `<workspace>/.agentproto/daemon-auth-token` and returned as `BootedSandbox.token`, and report the sandbox's real `lifecycle.autoResume` from `probe()` (stamped as `sandboxAutoResume` on the ledger row by `sandbox list --reconcile`). The e2b provider capabilities now advertise `autoResume` and `exposeLocalhostPorts`.
