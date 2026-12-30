---
"@agentproto/acp": patch
"@agentproto/harness": patch
---

A permission request the daemon refuses without asking (claude-code in `auto` mode) no longer reads to the agent as "User refused permission to run tool". The answer is a JSON-RPC error whose message says that nobody was asked, whether the auto mode classifier or another permission check raised the request, and what to do next; the call still does not run. Each refusal writes one line to the daemon's log with its cause, tool and session, never the call's input. `refusePermission` of `createAcpClient` now returns that text, or `undefined` to let the request through, instead of a boolean.
