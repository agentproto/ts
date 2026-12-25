---
"@agentproto/harness": patch
"@agentproto/adapter-opencode": patch
---

A harness launched through a version-pinned `npx` command now runs the copy installed with `npm install -g` when it is that exact version, instead of downloading the package a second time. On a small machine that download could exhaust memory and outlast the start timeout of the first OpenCode session. Any other installed version, and Windows, still go through `npx`.
