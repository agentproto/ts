---
"@agentproto/sandbox": minor
---

Add `bootstrapDaemon`, a shared daemon-bootstrap helper for sandbox providers: install the agentproto CLI, write the auth token to a 0600 env file, install a `systemd` or detached-loop supervisor, probe `/health`, and return the MCP URL with typed errors.
