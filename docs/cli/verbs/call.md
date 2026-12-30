# `agentproto call`

```text
agentproto call <name> [--<field> <value> ...] [--input <@file.json|json>] [--json]
                       [--wait-for-job [--job-timeout <seconds>]]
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
| `--json` | Print the full answer as JSON (the REST body: `{ result }`, a page, a job, or the full error body). Without it, the result is printed as is (a string) or as indented JSON. |
| `--wait-for-job` | A call that went on as a tool job (a detached call): wait for its result by reading `GET /tools/jobs/<id>`, then print it like any result. |
| `--job-timeout <seconds>` | How long `--wait-for-job` waits (default 600). Past it, the call exits `1` with `wait_timed_out` and the job id; the job keeps running. Needs `--wait-for-job`. |
| `--help`, `-h` | Show the usage; with a tool name, also the tool's options and which are required. |

A field that is not a scalar or a list of scalars (an object, a union, a
list of objects), or whose name is taken by the command (`json`, `input`,
`help`, `wait-for-job`, `job-timeout`), is reachable through `--input` only.
`agentproto call <name> --help` lists those fields, and an input error
repeats them. A tool field named `wait` keeps its own `--wait` option.

An unknown field is refused before anything runs, unless the tool's
schema accepts any key there.

## Output

| Result | Printed | Exit |
|--------|---------|------|
| A value | The value: a string as is, anything else as indented JSON. | `0` |
| A page (a tool that takes `cursor`) | The items. When there are more, stderr shows the same call with the next `--cursor` (`more: agentproto call <name> ... --cursor <next>`), every other option kept. | `0` |
| A detached call | The job id; stderr says how to wait for it (`--wait-for-job`) or read it (`tool_job_get`). | `0` |
| An error | `<code>: <message>` on stderr, the full error body with `--json`. | `2` or `1` |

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
| `1` | No daemon found, a refusal (an approval not yet given included), an unknown tool, a conflict, a failure, or a `--wait-for-job` that ran out (`wait_timed_out`, with the job id). The code is printed (`<code>: <message>`, or the JSON body with `--json`). |

## REST twin

`POST /tools/<name>` with the arguments as the JSON body:

| Status | Body |
|--------|------|
| `200` | A value: `{ "result": ... }`. A page (a tool that takes `cursor`): `{ "items": [...], "nextCursor"?: ... }` plus the tool's other fields (`total`, ...). |
| `202` | A detached call: `{ "jobId", "tool", "status": "running", "location" }`, with a `Location` header to read it at. |
| `400` | Invalid input: `{ "error": <code>, "message" }` (`invalid_input`, `invalid_*`, `bad_request`; unknown fields are also listed in `fields`) |
| `403` | A refusal, with its code in `error` (`tool_denied`, `caller_required`, `*_denied`, `*_refused`, `identity_*`, `tools_forbidden_credential` for a device or widget credential; from `app_call`: `caller-not-installed`, `not-declared`, `workflow-not-allowed`, `workflow-not-exposed`, ...) |
| `404` | Not found: `tool_not_found`, `not_found`, `*_not_found`, `no_such_*`, `provider-not-installed` (`app_call`) |
| `409` | A conflict: `conflict`, `stale_revision`, `*_in_use`, `already_*`, `version-mismatch` (`app_call`: the installed provider is outside the declared range), `host-too-old` (`app_call`: the provider needs a newer agentproto) |
| `500` | Any other code (or `tool_failed`) and its message (`app_call`: `workflow-failed`, `data-unavailable`, `not-enabled`; a wait bound reached returns `{ runId, status: "running" }` instead of a `timeout` error) |

A code is read the same with `-` or `_` (`session-refused` is a refusal) and
is answered as the tool spelled it.

`GET /tools/jobs/<id>` reads a detached call through `tool_job_get`: `202`
(same body) while it runs, then the tool's own result as above, or `500`
with `tool_failed`, `job_cancelled` or `job_timed_out`. Read it as the same
caller that started it. When that caller named itself in the query
(`?callerSessionId=<id>`), the `Location` repeats the claim; the session
token and a claim sent as a header have to be sent again.

MCP results are unchanged: this is the REST form of the same result.

## Example

```bash
agentproto call memory_search --help
agentproto call memory_search --query "release notes" --limit 5
agentproto call memory_search --input @search.json --limit 5 --json
agentproto call command_execute --input @long-job.json --wait-for-job --job-timeout 120
```

## See also

- [`tools.md`](./tools.md): list the tools this caller may call.
- [`permissions.md`](./permissions.md): answer a call held for approval.
