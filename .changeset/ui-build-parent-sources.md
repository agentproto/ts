---
"@agentproto/runtime": patch
"@agentproto/app": patch
---

`ui.build.sources` globs now follow `..` segments, so an app can rebuild its UI when a sibling workspace package changes. Such patterns used to match nothing.
