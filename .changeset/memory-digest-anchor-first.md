---
"@agentproto/runtime": patch
---

The memory digest (AIP-72 section 9) now orders by the most specific matching anchor first, then interleaves the item types round-robin among items of equal anchor, each newest first. A bounded digest no longer lets one numerous type hide the others, and an item anchored on the session's own project, task or PR comes before a global one.
