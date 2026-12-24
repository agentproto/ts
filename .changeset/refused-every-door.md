---
"@agentproto/runtime": patch
---

A tool a session is refused is now refused through every door that reaches it for that session, including `app_tool_call` and the app tool route: for a tool an app delivers, the session's explicit refusals are judged against every name the tool answers to, before any rule is read or any question is asked; for an imported tool an app exposes by name and also lists, the exposed name counts too; for a daemon tool an app lists, the call is judged as if the session had called the tool itself (its refusals, then the rules written for it). A call with no session behind it is unchanged.
