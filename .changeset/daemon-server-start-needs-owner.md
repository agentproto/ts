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
owner once, on a card (on Telegram, a link to the approval page only) that shows the whole command,
cwd and environment (secrets hidden, and said to be). A start too long to show
whole is refused. Nobody is offered a card that
would hide the value of a variable that changes what runs; only the operator is
offered one that shows such a variable, hides a secret-looking value under an
ordinary name (by its name, so read it) or whose command reads a hidden value
back. Once on record, sessions may use the server, and the files such a variable
names are not bound. After the update, an existing server whose environment sets
such a variable (PATH and HOME are the likely ones) is not taken on its own: the
daemon log names it, and sessions are refused until the owner imports it again
or starts it and says yes. Discovery and import answers
name a server's variables and flag those that change what runs. An http or sse
server that is the daemon itself, from an import or a config file, answers the
operator and paired devices only, outside a workflow step and not from an
app's page.

A process the daemon starts no longer presents the operator proof: it carries
`AGENTPROTO_DAEMON_PID`. This protects confined sessions; a program of the same
operating-system user that is not confined is outside its scope.
