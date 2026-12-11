---
"@agentproto/runtime": patch
---

`approval_get` now returns the exact pinned `payload` (read from `<id>/payload.json`) and its `contentSha256`, so a reader sees the full text a human approves. A payload over 64000 characters comes back cut, with `payloadTruncated: true`. `approval_consume` and the hash are unchanged.
