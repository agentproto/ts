---
"@agentproto/runtime": patch
---

A call made from an app's page under the owner's session key that fails now leaves the shape of the reason in the daemon's journal instead of the single word `call_failed`: the code the tool gave (`auth_profile_denied`), a `<tool>: no <thing>` refusal read as `agent_start:refused/auth_profile`, or `tool_error` when the answer cannot be read as either. Paths, addresses, secret-looking runs of characters and the call's arguments still never reach it, and the page keeps the same stable code. The page bridge also says that a call failed when it has no sentence of its own left to show, instead of staying silent.
