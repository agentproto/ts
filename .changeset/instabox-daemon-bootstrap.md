---
"@agentproto/sandbox-instabox": minor
---

Use the shared `bootstrapDaemon` helper from `@agentproto/sandbox` for the CLI install, 0600 env file, systemd unit, start and health probe, keeping the provider behavior unchanged. This removes the duplicated root helper exports `buildCliInstallCommand`, `environmentFileContents` and `writeDaemonUnitCommand` (no workspace package imported them); the shared helper owns that behavior. Env keys that are not valid shell identifiers and multi-line env values are now rejected by the shared helper's validation.
