---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

Command guard: session-supplied overrides are ignored.
`AGENTPROTO_COMMAND_GUARD_ALLOW` no longer lets a command through. An exception
is now granted by the operator with
`agentproto host guard-exception --session <id> --reason <why>`, is limited in
time and applies only to that session's processes. A refusal says how to ask.
