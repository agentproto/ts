---
"@agentproto/cli": patch
---

Give the `pack skill` / `pack build` integration tests a 30 s per-test timeout. They spawn the built CLI, and on a loaded CI runner a spawn took longer than vitest's 5 s default, failing tests whose CLI worked fine. Test-only change.
