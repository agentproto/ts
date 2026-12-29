---
"@agentproto/runtime": patch
---

An `imported:` tool reached through a link-session token's `ui.toolScope` (the owner opening's session link included) is now judged by the imported-call guard as `owner-opening:<account>`, like a call made with the owner's key: what would ask a human is refused, a `bypass` line never applies and `x-client-resolve` is not used. No `toolScope` names an imported tool today; this keeps a future one from passing as the operator at the machine.
