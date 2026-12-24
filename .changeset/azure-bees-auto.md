---
"@agentproto/runtime": patch
---

Share one walk over agent cards (workspace `.agents/` and installed apps' bundled agents) between the `on` scanner and later readers. Cards are keyed per origin (the agent id for a workspace card, `app/<appId>/<agentId>` for an app card), so two different apps shipping the same agent id are two agents. The `on` scanner is unchanged, with one exception: an app that lists the same agent id more than once now binds only the first card and the others are reported as `app/<appId>/<agentId>` "duplicate agent id" (before, all bound under the same binding ids).
