---
"@agentproto/sandbox-e2b": minor
"@agentproto/sandbox": minor
"@agentproto/runtime": minor
---

E2B boxes accept `config.network.exposeLocalhostPorts` (forwarded to `Sandbox.create`), start the in-box daemon with a generated bearer auth token in the box's `~/.agentproto/config.json` and token file (outside workspaces, never in argv) returned as `BootedSandbox.token`, verify the running daemon's auth gate without killing it on a read error or mismatch, and expose `connectForExec` so one-shot `sandbox exec` never restarts a daemon. They report the sandbox's real `lifecycle.autoResume` from `probe()` (stamped as `sandboxAutoResume` on the ledger row by `sandbox list --reconcile`). The e2b provider capabilities advertise `autoResume` and `exposeLocalhostPorts`, and `sandbox app serve` sends the box daemon auth headers.
