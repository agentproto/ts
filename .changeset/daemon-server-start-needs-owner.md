---
"@agentproto/runtime": minor
"@agentproto/cli": patch
---

The daemon now starts a stdio MCP server only when it has it on record. What is
in place at the first start is recorded without asking and logged by name; after
that, an import made with the operator's proof or from a paired device is
recorded, and any other new or changed command asks the owner once. An imported
server that is the daemon itself answers the operator and paired devices only.

A process the daemon starts no longer presents the operator proof: it carries
`AGENTPROTO_DAEMON_PID`. This protects confined sessions; a program of the same
operating-system user that is not confined is outside its scope.
