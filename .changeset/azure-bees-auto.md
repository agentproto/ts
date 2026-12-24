---
"@agentproto/runtime": patch
---

Share one walk over agent cards (workspace `.agents/` and installed apps' bundled agents) between the `on` scanner and later readers. The walk picks one winner per agent id (a workspace card wins over an app card) and records duplicate ids as conflicts for later readers. The `on` scanner behaves as before, including for two apps shipping the same agent id.
