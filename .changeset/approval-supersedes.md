---
"@agentproto/runtime": minor
---

`approval_request` now accepts `supersedes`: the new pending request closes the old card it replaces, after checking the old one with the same right as `approval_cancel`, and returns `superseded` or `supersedeFailed`. `approval_cancel` writes the cancelled record to disk before updating memory, so a failed write leaves the card pending in memory and on disk with no event emitted.
