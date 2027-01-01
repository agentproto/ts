---
"@agentproto/sandbox": minor
"@agentproto/sandbox-box": patch
---

Add `requireAuth` and `beforeConfigure` options to the shared `bootstrapDaemon` helper, and use the helper for `@agentproto/sandbox-box`'s CLI install, 0600 env file, systemd unit, setup commands, start and health probe. Box keeps its unauthenticated daemon and `box host` ordering, and env secrets now travel through Box's file API instead of exec command strings.
