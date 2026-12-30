---
"@agentproto/runtime": minor
"@agentproto/cli": patch
---

The daemon now starts a stdio MCP server only when it has it on record. What is
in place at the first start (stored imports and harness configs; editor configs
such as Cursor's apart) is recorded without asking and logged by name, except a
server whose environment changes what runs: the operator imports that one. After
that, an import made with the operator's proof, outside a workflow step and not
from an app's page, is recorded, and any other new or changed command asks the
owner once, on a card read on the approval page that shows the whole command,
cwd and environment (secrets hidden, and said to be). A start too long to show
whole is refused. Only the operator adds or changes a server whose environment
changes what runs, holds a secret-looking value under an ordinary name, or is
read back by its command line while hidden; once on record, sessions may use it,
and the files such a variable names are not bound. Discovery and import answers
name a server's variables and flag those that change what runs. An http or sse
server that is the daemon itself, from an import or a config file, answers the
operator and paired devices only, outside a workflow step and not from an
app's page.

A process the daemon starts no longer presents the operator proof: it carries
`AGENTPROTO_DAEMON_PID`. This protects confined sessions; a program of the same
operating-system user that is not confined is outside its scope.
