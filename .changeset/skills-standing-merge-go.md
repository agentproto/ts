---
"@agentproto/skill-pack-agentproto": patch
---

The `ap-git-hygiene` skill and the review-lanes reference now follow a standing merge go-ahead when the repo's `AGENTS.md` records one: an agent merges a PR that passes every check listed there, instead of asking for a yes on each PR. Auto-merge stays off limits.
