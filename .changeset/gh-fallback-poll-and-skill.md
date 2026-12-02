---
"@agentproto/sentinel": patch
"@agentproto/pr-outcome": patch
"@agentproto/skill-pack-agentproto": patch
---

The `local-gh` fallback provider polls one sentinel at most every 5 minutes and waits 15 minutes after a GitHub rate limit (HTTP 403 or 429) instead of retrying within 30 s. The agentproto skill now tells agents to wait for the PR, CI and review events the daemon already receives instead of looping on `gh run view` or `gh pr checks`.

The PR outcome collector revalidates its single-page REST reads with `If-None-Match`: an unchanged answer is a 304 served from the cache and does not count against the rate limit. Paginated answers are never cached.
