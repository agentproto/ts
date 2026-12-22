---
"@agentproto/runtime": patch
---

Sandbox sessions now keep their host parent reachable and can be restarted over HTTP:

- `message_parent` from inside a box no longer requires configuring `AGENTPROTO_PARENT_RELAY_URL` separately when the daemon already has a public origin: the parent relay falls back to `AGENTPROTO_PUBLIC_URL` / `AGENTPROTO_PUBLIC_HTTP_ORIGIN`, then the configured `ingress.publicUrl` or active ingress tunnel.
- `POST /sessions/:id/restart` and cron `prompt-session` revivals now pass the daemon's sandbox provider resolver into `restartAgentSession`, so a sandbox session re-attaches its existing box instead of failing with "no sandbox provider resolver wired".
