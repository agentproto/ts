---
"@agentproto/adapter-mastracode": patch
---

Pin the mastracode harness to 0.52.1. 0.51.0 pinned `@mastra/core` 1.87.0 but let its `@mastra/code-sdk` dependency float to 1.23.x, which needs `@mastra/core` 1.88 or newer, so a fresh install failed at import (`does not provide an export named 'ACCOUNT_SWITCH_PART_TYPE'`). 0.52.1 ships a consistent pair.
