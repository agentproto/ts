---
"@agentproto/runtime": patch
"@agentproto/cli": patch
---

Creating a tunnel that fails to start no longer leaves a ghost `error` descriptor in the tunnel list: `TunnelRegistry.create` rolls back the unstarted entry and persists the rollback. `agentproto tunnel create` now checks for a local `cloudflared` binary before asking the daemon to create anything and prints install instructions when it is missing; daemon-side create errors are printed as readable messages rather than the raw JSON envelope.
