---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

One result shape for `/tools` and `agentproto call`. The daemon reads each call's MCP result once into a neutral result (a value, a page, a detached job, or an error with a stable code), then answers it per surface. MCP output is unchanged for every tool.

Visible changes on REST (`POST /tools/<name>`):

- A paged tool (one that takes `cursor`) answers `200 { items, nextCursor? }` plus its other fields (`total`, ...), not `{ result: { ... } }`. Its unpaged form (`{ jobs: [...] }`, `{ roles: [...] }`) is read the same way, the list under `items`.
- A call the tool-call detach wrapper detached answers `202 { jobId, tool, status: "running", location }` with `Location: /tools/jobs/<id>` (which repeats a `?callerSessionId=` claim the call carried in its query). New: `GET /tools/jobs/<id>` reads that job through `tool_job_get`: `202` while it runs, then the tool's own result (value, page or error), or `500` with `tool_failed`, `job_cancelled` or `job_timed_out`.
- Errors carry their code (`{ error: <code>, message }`) and a status by kind: 400 for invalid input (`invalid_input`, `invalid_*`, `bad_request`), 403 for a refusal (`tool_denied`, `caller_required`, `operator_only`, `*_denied`, `*_refused`, `identity_*`, `*_forbidden*`, ...), 404 for not found (`not_found`, `*_not_found`, `no_such_*`), 409 for a conflict (`conflict`, `stale_revision`, `*_in_use`, `already_*`), else 500. A code reads the same with `-` or `_` (`session-refused` is a refusal). A code a tool gives as `<tool> failed [<code>]: ...` text is read too. Before, only a refusal and SDK input errors had their own status, everything else was 500.
- `approval_required` stays a 403 refusal for now.

Visible changes on `agentproto call`:

- A page prints its items, and on stderr the same call with the `--cursor` that reads the next one.
- A detached call prints its job id (exit 0). `--wait-for-job` waits for its result through `GET /tools/jobs/<id>`, bounded by `--job-timeout <seconds>` (default 600); past it, exit 1 with `wait_timed_out` and the job id.
- Exit codes: 0 ok, 2 invalid input, 1 a refusal, not found, conflict or failure; the code is printed, and with `--json` the full error.
- A tool field named `wait-for-job` or `job-timeout` is passed through `--input`, like `json`, `input` and `help`. A tool's own `wait` field keeps its `--wait` option.
