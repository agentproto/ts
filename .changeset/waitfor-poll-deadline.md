---
"@agentproto/collect": patch
---

`transport.waitFor` of the browser transport now ends with `empty` when the poll that was bounded by what was left of its deadline runs out, even if its timer fires just before the clock says the deadline is reached. It used to be reported as a `network` error in that one-millisecond window.

A timeout of a step that runs before the poll's script (checking that the page is still ours, with the navigation timeout) stays a `network` error: only the script of the poll is recognised as the end of the wait.
