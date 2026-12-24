---
"@agentproto/runtime": patch
---

An app tool a session is refused by its exposed name is now refused through every door that reaches it for that session, including `app_tool_call` and the app tool route: the session's explicit refusals are judged against every name the tool answers to, before any rule is read or any question is asked. A call with no session behind it is unchanged.
