---
"@agentproto/runtime": patch
---

An `imported:` tool reached through a link-session token's `ui.toolScope` is now judged as a call from a phone, not as the operator at the machine. This acts today on every app that lists an imported tool in its `toolScope`. The call reaches the imported-call guard as `app-link:<account>` (`owner-opening:<account>` when the token was obtained with an owner key): an `ask` (approvals rules, hooks, `tools.modes`) is refused instead of opened, a `bypass` line never applies and `x-client-resolve` is not used, so where `approvals.rules` exists with no rule for such a tool, its buttons are now refused. The alias must be bound to the app of the token in the imports file, `mcp_imported_call` and `mcp_app_tool_call` are refused under any link token, and a token obtained with an owner key also needs the operator's `apps.ownerOpening.importedOpen` agreement for that exact tool. A tool pinned on a claim such as `$link.instance` with no rule still runs.
