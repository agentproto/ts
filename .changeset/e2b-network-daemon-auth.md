---
"@agentproto/sandbox-e2b": minor
"@agentproto/sandbox": minor
"@agentproto/runtime": minor
---

E2B boxes accept `config.network.exposeLocalhostPorts` (forwarded to `Sandbox.create`), start the in-box daemon with a generated bearer auth token in the box's `~/.agentproto/config.json` (mode 0600 enforced; unreadable config refused) and token file (outside workspaces, never in argv) returned as `BootedSandbox.token`, verify the running daemon's auth gate without killing it on a read error, mismatch or non-2xx/5xx gate answer, leave the daemon running during boot-time reattach, and expose `connectForExec` (with the full connect timeout) so one-shot `sandbox exec` never restarts a daemon. They reuse a stored daemon token when restarting a daemon, return only the verified daemon token (never a different traffic token), report the sandbox's real `lifecycle.autoResume` from `probe()` (absent stays absent; stamped as `sandboxAutoResume` by `sandbox list --reconcile` and cleared when gone or no longer reported). The e2b provider capabilities advertise `autoResume` and `exposeLocalhostPorts`, and `sandbox app serve` sends the box daemon auth headers.
