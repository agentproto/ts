---
"@agentproto/runtime": patch
---

Sandbox sessions now keep their host parent reachable and can be restarted over HTTP:

- `message_parent` from inside a box no longer requires configuring `AGENTPROTO_PARENT_RELAY_URL` separately when the daemon already has a stable, ingress-proven public origin: parent messaging falls back to `AGENTPROTO_PUBLIC_URL` / `AGENTPROTO_PUBLIC_HTTP_ORIGIN`, then the configured `ingress.publicUrl` or active ingress tunnel when the ingress guard has proven that origin reaches this daemon alone. The credential relay stays opt-in (explicit `AGENTPROTO_PARENT_RELAY_URL` only), and relay URLs must be https except on loopback.
- `POST /sessions/:id/restart` and cron `prompt-session` revivals now pass the daemon's sandbox provider resolver into `restartAgentSession`, so a sandbox session re-attaches its existing box instead of failing with "no sandbox provider resolver wired".
