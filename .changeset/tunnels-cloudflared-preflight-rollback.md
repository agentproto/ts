---
"@agentproto/runtime": patch
"@agentproto/cli": patch
---

Creating a tunnel that fails to start no longer leaves a ghost `error` descriptor for local-state providers: `TunnelRegistry.create` rolls back the unstarted entry and persists the rollback, while remote-state providers (`cloudflare-managed`, `cloudflare-provisioned`) keep their error descriptor so `purge`/`delete` can still clean up remote resources. `agentproto tunnel create` now checks for a local `cloudflared` binary before asking the daemon to create anything and prints the shared install instructions when it is missing (with `AGENTPROTO_TUNNEL_SKIP_BINARY_CHECK=1` for forwarded daemons); daemon-side create errors are printed as readable messages rather than the raw JSON envelope.
