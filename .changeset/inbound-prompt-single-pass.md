---
"@agentproto/runtime": patch
---

Inbound watcher prompts are rendered in a single pass: inserted values are no longer re-expanded by a later tag, and a value holding `$&`, `$$`, `` $` `` or `$'` is printed as it is.
