---
"@agentproto/ts": patch
---

Pin `esbuild` via pnpm override to `>=0.28.2 <0.29` so the lock no longer resolves `esbuild@0.27.7` (dev-server file-read advisory). `pnpm audit --audit-level high` passes after the update.
