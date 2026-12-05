---
"@agentproto/mcp-app-host": patch
---

`@agentproto/mcp-app-host` now declares `@agentproto/apps` as a dev dependency. Its panel bridge round-trip test imports the bridge script from that package's sources, so a filtered install (`pnpm install --filter @agentproto/mcp-app-host...`) left the script's own imports unresolved and `check-types` failed. No change to the published package.
