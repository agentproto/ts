---
"@agentproto/runtime": minor
"@agentproto/cli": patch
---

The daemon now starts a stdio MCP server only when it has it on record. What is
in place at the first start (editor configs such as Cursor's apart) is recorded
without asking and logged by name; after
that, an import made with the operator's proof outside a workflow step is
recorded, and any other new or changed command asks the owner once, on a card
that shows the whole command, cwd and environment (secret values hidden). A
start too long to show whole, or one whose environment changes what runs and is
not the operator's, is refused. An http or sse server that is the daemon itself,
from an import or a config file, answers the operator and paired devices only.

A process the daemon starts no longer presents the operator proof: it carries
`AGENTPROTO_DAEMON_PID`. This protects confined sessions; a program of the same
operating-system user that is not confined is outside its scope.
