---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

Command guard: the environment variable `AGENTPROTO_COMMAND_GUARD_ALLOW` is now
ignored. An exception is granted by the operator with
`agentproto host guard-exception --session <id> --reason <why>`, is limited in
time, applies only to that session's processes, and is journaled when granted or
revoked. Scripts that set the variable must be changed. The guard's other
environment settings are unchanged and are still read.
