# `agentproto call`

```text
agentproto call <name> [--<field> <value> ...] [--input <@file.json|json>] [--json]
agentproto call <name> --help
```

Call one daemon tool by its MCP name (see [`agentproto tools`](./tools.md)
for the names this caller may use). The call goes through the same
per-caller path as `/mcp`: same identity, rights, call gate and input
validation.

Requires a running daemon ([`serve.md`](./serve.md) or
[`daemon.md`](./daemon.md)).

## Options

| Option | Purpose |
|--------|---------|
| `--<field> <value>` | One option per field of the tool's input schema. A string, number, integer or enum field takes one value; a list of scalars is repeatable (`--tag a --tag b`). A number or integer is checked before the call. |
| `--<field>` / `--no-<field>` | A boolean field: `--<field>` sends `true`, `--no-<field>` sends `false`. Giving both is an error. |
| `--input <@file.json\|json>` | The arguments as a JSON object, read from a file (`@path`) or given inline. A `--<field>` option overrides the same field of `--input`. |
| `--json` | Print the full answer as JSON (the full error body on a refusal or failure). Without it, the result is printed as is (a string) or as indented JSON. |
| `--help`, `-h` | Show the usage; with a tool name, also the tool's options and which are required. |

A field that is not a scalar or a list of scalars (an object, a union, a
list of objects), or whose name is taken by the command (`json`, `input`,
`help`), is reachable through `--input` only. `agentproto call <name>
--help` lists those fields, and an input error repeats them.

An unknown field is refused before anything runs, unless the tool's
schema accepts any key there.

## Identity

Inside a session the daemon spawned (`AGENTPROTO_SESSION_ID` is set), the
call names that session (`x-agentproto-caller-session-id`), so the tool
runs with the session's rights. A claim is proven by the session's token
when the daemon delivered one; a bare claim never carries the grants of
the session's manifest (exposed app tools, `create_tool`, `delete_tool`,
`create_agent`). The call never runs as the operator on a session's
behalf. Outside a session, it uses the daemon bearer of this machine.

## Exit codes

| Code | Meaning |
|------|---------|
| `0` | The tool ran; its result was printed. |
| `2` | Invalid input: a bad option or value, a malformed `--input`, an unknown field, or input the tool's schema rejects (HTTP 400). |
| `1` | No daemon found, a refusal (an approval not yet given included), an unknown tool, or a failure. The code is printed (`<code>: <message>`, or the JSON body with `--json`). |

## REST twin

`POST /tools/<name>` with the arguments as the JSON body:

| Status | Body |
|--------|------|
| `200` | `{ "result": ... }` |
| `400` | `{ "error": "invalid_input", "message": ... }` (unknown fields are also listed in `fields`) |
| `403` | A refusal, with its code in `error` (`tools_forbidden_credential` for a device or widget credential) |
| `404` | `{ "error": "tool_not_found", ... }` |
| `500` | The tool's own code (or `tool_failed`) and its message |

Pagination and long jobs keep their MCP form.

## Example

```bash
agentproto call memory_search --help
agentproto call memory_search --query "release notes" --limit 5
agentproto call memory_search --input @search.json --limit 5 --json
```

## See also

- [`tools.md`](./tools.md): list the tools this caller may call.
- [`permissions.md`](./permissions.md): answer a call held for approval.
