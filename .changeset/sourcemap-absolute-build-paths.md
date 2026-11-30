---
"@agentproto/cli": patch
"@agentproto/runtime": patch
"@agentproto/corpus": patch
---

Published source maps no longer carry absolute build paths. Source maps embed the full text of each bundled source file (`sourcesContent`), so absolute local paths written in comments of `@agentproto/runtime` and `@agentproto/corpus` sources ended up inside the `@agentproto/cli` maps. Those comments now use generic placeholder paths. A new `scripts/check-published-paths.mjs` check, run in CI and before `changeset publish`, fails when any published file or source map contains an absolute local path or the build user's name.
