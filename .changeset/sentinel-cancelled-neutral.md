---
"@agentproto/sentinel": patch
---

Sentinel: treat a `cancelled` check as neutral instead of a CI failure. A workflow with `cancel-in-progress` can cancel a superseded check while sibling checks succeed, or leave a whole suite cancelled; both local-gh scopes now roll such a suite up to `neutral` rather than a false CI failure, and a cancelled check is not over-reported as green. A cancelled check rerun as a failure on the same head still emits its CI failure event.
