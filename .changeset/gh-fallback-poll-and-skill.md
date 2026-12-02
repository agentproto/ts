---
"@agentproto/sentinel": patch
"@agentproto/skill-pack-agentproto": patch
---

The `local-gh` fallback provider polls one sentinel at most every 5 minutes and waits 15 minutes after a GitHub rate limit instead of retrying within 30 s. `sentinel_poll_now` keeps that floor and says so. The agentproto skill now tells agents to wait for the PR, CI and review events the daemon already receives instead of looping on `gh run view` or `gh pr checks`.
