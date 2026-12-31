---
"@agentproto/runtime": minor
"@agentproto/cli": patch
"@agentproto/provider-kit": patch
---

New tunnel provider `cloudflare-token`: runs a Cloudflare tunnel created outside the daemon with its connector token, read from an owner-only `0600` file configured through `setup_tunnel_provider` (owner proof only). The token is passed to `cloudflared` via `TUNNEL_TOKEN` only and is never stored in the credentials file, echoed by a tool or logged. The tunnel refuses to start while the daemon's own fixed bearer token (`--auth-token` / `daemon.authToken`) is not active. Multi-field setup tools now declare their fields as optional in the shared schema and enforce requiredness per provider once the slug is known.
