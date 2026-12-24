---
"@agentproto/collect": patch
---

`transport.waitFor` of the browser transport now ends with `empty` when the poll that was bounded by what was left of its deadline runs out, even if its timer fires just before the clock says the deadline is reached. It used to be reported as a `network` error in that one-millisecond window.
