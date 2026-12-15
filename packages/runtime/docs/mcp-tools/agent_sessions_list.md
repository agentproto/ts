# agent_sessions_list

List agent-CLI sessions tracked by the daemon. Equivalent to
`session_list({kind: "agent-cli"})`, but filtered to the agent-CLI subset.

## filters

- `kind` — optional override of the default `agent-cli` filter (`all` returns every kind)
- `onlyAlive` — when true, only running/starting sessions
- `status` — filter by exact status (`starting` | `running` | `exited` | `killed` | `error`)
- `includeArchived` — also include archived sessions (default false)

## output

Compact by default (id, kind, name, label, status, provisioning, command, cwd,
model, busy, awaitingInput, blockedOn, lastActivityAt, startedAt, exitCode,
depth, parentSessionId, lastTurnErroredAt). Sandbox-linked rows also include
`remote`, `sandboxId`, `sandboxProvider`, and `adapterSessionId` when present.

Pass `full: true` (or `compact: false`) for the complete, unprojected
per-session record. Supports `limit`/`cursor` pagination and `fields`.
