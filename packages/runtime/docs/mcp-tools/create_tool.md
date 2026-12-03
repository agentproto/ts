# create_tool

Author an AIP-14/AIP-30 tool pair (`.agentproto/tools/<id>/TOOL.md` +
`.agentproto/drivers/<id>/DRIVER.md`) in this workspace.

GATED by the CALLER'S own AIP-42 manifest `actions.granted` (default-denied; the
daemon resolves the caller identity — no agent id is accepted from the
payload). A tool cannot be overwritten before its minimum lifetime (default 1h),
and only a tool this verb authored may be overwritten. Use `delete_tool` to
remove one (bounded by a per-day delete limit). Created tools default to
`approval: "always"`.

Call the authored tool with `created_tool_call` — it never appears as its own
MCP tool.

## driver

The dispatch declaration:

- `kind: "cli"` → `bin` + `argv`; `${input.<name>}` is replaced by that input;
  stdout must be JSON.
- `kind: "http"` → `baseUrl` (+ optional `method`, `path`).
