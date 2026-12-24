---
"@agentproto/runtime": patch
---

Share one walk over agent cards (workspace `.agents/` and installed apps' bundled agents) between the `on` scanner and later readers. The walk picks one winner per agent id (a workspace card wins over an app card) and records duplicate ids as conflicts for later readers. The `on` scanner is unchanged, with one exception: an app that lists the same agent id more than once now binds only the first card and the others are reported as `app/<appId>/<agentId>` duplicates (before, all bound under the same binding ids). Two different apps shipping the same id still both bind.
