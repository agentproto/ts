---
"@agentproto/sandbox-e2b": minor
"@agentproto/runtime": patch
"@agentproto/cli": patch
"@agentproto/adapter-opencode": patch
---

e2b sandboxes can receive host files at boot (`config.uploads`, confined to `AGENTPROTO_SANDBOX_UPLOAD_ROOT`) and restart a template-autostarted daemon (`config.restartDaemon`), which the harness conformance suite uses to run a PR's own build in the box. A shared sandbox box is no longer torn down when one of its sessions closes while others still use it (a spawn without a workspace did not join the box's refcount). The opencode `lean` mode's MCP override is now a valid typed entry, so a fresh box no longer logs "Ignoring MCP config entry without type" on every lean spawn.
