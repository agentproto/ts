---
"@agentproto/runtime": patch
---

Internal refactor, no behavior change: move the app UI serving routes (`/apps/:appId/ui` page, web manifest and icons, UI assets, iframe-embed checks, external blobs, store redirect helpers) out of `http-server.ts` into `http-app-ui.ts`. The public names stay re-exported from `http-server.ts`.
