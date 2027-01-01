---
"@agentproto/sandbox-instabox": patch
---

Use the shared `bootstrapDaemon` helper from `@agentproto/sandbox` for the CLI install, 0600 env file, systemd unit, start and health probe, removing the duplicated instabox provisioning code while keeping its behavior and public provider API unchanged.
