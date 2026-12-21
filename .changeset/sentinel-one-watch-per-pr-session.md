---
"@agentproto/sentinel": patch
"@agentproto/runtime": patch
---

One sentinel per PR and session: the PR auto-link and an explicit `sentinel_watch` fired together (for example a hook that watches the PR right after `gh pr create`) now share one lock and join a single sentinel, instead of creating two that delivered every event twice. When the explicit watch comes first, the auto-link merges into it (types unioned, the more eager urgency wins). Run watches armed by `gh workflow run` take the same lock.
