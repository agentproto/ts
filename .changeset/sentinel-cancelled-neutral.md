---
"@agentproto/sentinel": patch
---

Sentinel: treat a `cancelled` check as neutral instead of a CI failure when the rest of the suite passes. A workflow with `cancel-in-progress` can cancel a superseded check while sibling checks succeed; both local-gh scopes now report the rollup of the remaining checks rather than a false CI failure.
