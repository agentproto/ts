# `agentproto tools`

```text
agentproto tools [--json]
```

List the daemon tools this caller may call, by their MCP name. Each one is
then called with [`agentproto call <name>`](./call.md). The list is the one
`/mcp` would give the same caller: same identity, same rights, same tools.

Requires a running daemon ([`serve.md`](./serve.md) or
[`daemon.md`](./daemon.md)). Discovery follows the same layered order as
[`sessions.md`](./sessions.md).

## Flags

| Flag | Purpose |
|------|---------|
| `--json` | Print `{ "tools": [...] }`: each tool's `name`, `description`, `inputSchema` (JSON Schema) and `access`. On a refusal, print the full error body. |
| `--help`, `-h` | Show the usage. |

Without `--json`, one line per tool: its name, its `access` (`read`,
`write` or `approve`) and the first line of its description.

## Identity

Inside a session the daemon spawned (`AGENTPROTO_SESSION_ID` is set), the
request names that session (`x-agentproto-caller-session-id`), so the
daemon answers with the session's rights. A claim is proven by the
session's token when the daemon delivered one; a bare claim never carries
the grants of the session's manifest. The verb never runs as the operator
on a session's behalf. Outside a session, the call uses the daemon bearer
of this machine.

## Exit codes

| Code | Meaning |
|------|---------|
| `0` | The list was printed. |
| `2` | Invalid flags. |
| `1` | No daemon found, a refusal, or a failure. The error code is printed (`<code>: <message>`, or the JSON body with `--json`). |

## REST twin

`GET /tools` on the daemon returns the same `{ "tools": [...] }` body. A
device or widget credential is refused (`403 tools_forbidden_credential`).

## Example

```bash
agentproto tools
agentproto tools --json | jq -r '.tools[] | select(.access == "read") | .name'
```

## See also

- [`call.md`](./call.md): call one of these tools.
- [`permissions.md`](./permissions.md): requests held for approval.
