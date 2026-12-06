---
"@agentproto/adapter-mastra-agent": patch
---

The Mastra adapter's event mapper now reads `message_update` events structurally, so it type-checks and builds its declaration files against both the compact `{ id, event }` shape (newer `@mastra/core`) and the older `{ message }` shape. Previously a consumer that resolved an older `@mastra/core` failed the adapter's `.d.ts` build with TS2339 errors.
