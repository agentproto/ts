---
"@agentproto/runtime": patch
---

Add a built-in table of run tools to tool-call detach: a tool whose built-in `auto` setting applies only to a call that waits for a run, while a call that does not wait stays synchronous unless the call itself asks, and a tool with `_meta.ui` in that table is wrapped. The table ships empty, so nothing changes for an unconfigured host.
