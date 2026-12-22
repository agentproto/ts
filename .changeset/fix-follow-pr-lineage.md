---
"@agentproto/runtime": patch
---

Inherit delivered PR-event claims across a follower's replacement lineage so a successor session does not receive old `pr-opened` follow events after a restart, and skip `pr-opened` for PRs that started before the follow was created.
