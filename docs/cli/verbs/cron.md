# `agentproto cron`

```text
agentproto cron add --schedule <cron-expr>
                    (--command <cmd> [--args <arg>...] [--cwd <dir>] [--timeout-ms <duration>]
                     | --harness <slug> --prompt <text> [--cwd <dir>] [--model <id>]
                                       [--options-json <json|@file>]
                     | --target-session <id> --prompt <text>)
                    [--label <text>] [--once] [--notify always|onFailure] [--json]
agentproto cron list   [--json]
agentproto cron remove <id>                    (aliases: delete, rm)
agentproto cron run    <id> [--json]
```

`--timeout-ms` accepts a duration string. Because the flag name already declares
milliseconds, the value must be a bare integer or carry an `ms` suffix (`30s`
and `5m` are rejected).

`--notify` controls how loudly a successful command run is heard by sessions
following it. The default, `always`, wakes them. `onFailure` delivers the
success to their inbox as `fyi` instead, and only a non-zero exit wakes them.

Manage durable cron jobs on the daemon — run a command, spawn an agent, or
re-prompt a live session on a schedule. Jobs persist to
`~/.agentproto/cron-jobs.json` and survive daemon restarts.

Each job records `createdBy` (operator, system, external, or a session with
`proven` or `claimed` proof), frozen at creation and shown by `cron_create` and
`cron_list`. A job created before this change shows no `createdBy`. The
operator caller (CLI, hooks, desktop, anonymous loopback) is
`{ kind: "operator" }`. The field records who created the job and how well
proven they were; it is distinct from `ownedBy` (which governs lifetime and
is moved by `rearmSessionTarget`). A fired job still runs as the operator and
is not clamped by its creator yet.

Requires a running daemon ([`serve.md`](./serve.md) or
[`daemon.md`](./daemon.md)); the verb drives the `/cron` HTTP routes.

**Fires missed during downtime are not backfilled.** A recurring job resumes
from "now" after a restart rather than catching up on what it slept through.

## Schedule

A 5-field cron expression in **local time**:

```text
minute(0-59) hour(0-23) day-of-month(1-31) month(1-12) day-of-week(0-7, 0=Sun)
```

Jobs recur indefinitely by default. `--once` fires a single time, then
deactivates the job (it stays listed, inactive).

## Action kinds

Exactly one per job: `--command`, `--harness`, and `--target-session` are
mutually exclusive, and passing none or more than one exits `2`.

| Kind | Flag | What it does |
|------|------|--------------|
| Command | `--command <cmd>` | Runs an allowlisted shell command. Must be listed in `<workspace>/.agentproto/allowed-commands.json`. |
| Agent | `--harness <slug>` | Spawns a **brand-new** agent session and prompts it. Requires `--prompt`. |
| Prompt-session | `--target-session <id>` | Re-prompts an existing session **in place** — no new session is spawned. Requires `--prompt`. Accepts a session id or the label-target spelling `agent:<label>`, which is resolved to a session at fire time: a live session with that label, else the newest one when it ended without being retired, revived. |

A prompt-session fire never interrupts its target and never piles up:

- **Mid-turn target:** the prompt is queued and delivered after the turn. A job
  holds one waiting prompt per session; later fires refresh it.
- **Target that ended on its own** (idle, crash, daemon restart): it is resumed.
- **Target that was stopped, archived or replaced:** a live successor is
  prompted instead; without one the run fails and the error names
  `session_restart`. A cron never wakes such a session.

A job that keeps failing is auto-paused (after 2 runs in a row by default).
`cron_list` and `cron_get` show why in `health.pausedReason`, and the session
that owns or created the job gets a notice in its inbox.

## Subverbs

### `add`

Creates a job via `POST /cron` and prints its id, schedule, recurrence, and
next run.

| Flag | Default | Description |
|------|---------|-------------|
| `--schedule <cron-expr>` | *(required)* | 5-field expression, local time. |
| `--command <cmd>` | — | Allowlisted command to run. |
| `--args <arg>` | — | Argument for `--command`; repeatable. |
| `--harness <slug>` | — | Harness to spawn a fresh session from. `--adapter` is a deprecated alias of `--harness`: it still works and prints a deprecation line on stderr. |
| `--target-session <id>` | — | Session to re-prompt in place — a session id, or `agent:<label>` resolved to a session at fire time. |
| `--prompt <text>` | — | The turn to send. Required with `--harness` or `--target-session`. |
| `--cwd <dir>` | — | Working dir (command and agent kinds). |
| `--model <id>` | — | Model override (agent kind). |
| `--options-json <json\|@file>` | — | Extra `agent_start` spawn fields beyond the discrete flags (agent kind only). Inline JSON or `@<file>`. Discrete flags (`--cwd`, `--model`, `--harness`) win on collision. A `kind` key is refused. |
| `--timeout-ms <duration>` | — | Command timeout (command kind). Bare integer or explicit `ms` suffix only; `s`/`m`/`h` are rejected because the flag name already declares milliseconds. |
| `--label <text>` | — | Human-readable label, shown by `list`. |
| `--notify <mode>` | `always` | `always` wakes followers on success; `onFailure` makes a successful command run an `fyi` inbox entry and only a non-zero exit wakes. |
| `--once` | `false` | Fire once, then deactivate. |
| `--json` | `false` | Emit the created job as JSON. |

### `list`

Lists every job via `GET /cron` — label, schedule, recurring/one-shot,
active/inactive, notify mode, next run, last run, and last result. One job's
full record and its live run state (`running`, `runningSessionId`) are
available from `GET /cron/:id`.

| Flag | Default | Description |
|------|---------|-------------|
| `--json` | `false` | Emit `{"jobs":[…]}` as JSON. |

### `remove <id>`

Deletes a job via `DELETE /cron/:id`. Accepts `delete` and `rm` as aliases.

### `run <id>`

Fires a job **now** via `POST /cron/:id/run`, out of band, and reports the
result. The response carries `fired` (`false` when a run is already in
progress) plus `sessionId` when the action produced one; a manual fire during
an ongoing observation does not start a second run.

The reverse holds too: a scheduled slot that comes due while a run (manual or
scheduled) is still being observed does not start a second run and is not
lost. The slot stays due, so the first tick after the observation ends fires it
once, late. Several slots missed during one long observation collapse into that
single fire.

A manual fire is the *same* fire the scheduler would have run, not a rehearsal:
it records `lastResult`, and on a `--once` job it **consumes the single fire**
— the job deactivates just as if its schedule had come round. A recurring job's
`nextRunAt` is recomputed from its expression, so its cadence is unchanged.

| Flag | Default | Description |
|------|---------|-------------|
| `--json` | `false` | Emit the full run result as JSON. |

## Examples

```bash
# One-shot smoke test a minute from now
agentproto cron add --schedule "* * * * *" --command echo --args hello --once

# A quiet health check: success is fyi, only a failure wakes followers
agentproto cron add --schedule "*/30 * * * *" --command curl --args -fsS http://localhost:8080/health \
  --notify onFailure

# Weekday-morning standup — a fresh agent session each time
agentproto cron add --schedule "0 9 * * 1-5" \
  --harness claude-code --prompt "daily standup" --label "standup"

# Check in on a long-lived session every 15 minutes, in place
agentproto cron add --schedule "*/15 * * * *" \
  --target-session sess_abc123 --prompt "status?"

# Same, but target by label — resolved to a session at fire time
agentproto cron add --schedule "*/15 * * * *" \
  --target-session agent:pm --prompt "status?"

# Spawn an agent with a custom MCP server every 2 hours
agentproto cron add --schedule "0 */2 * * *" --harness my-adapter \
  --prompt "health check" \
  --options-json '{"mcpServers":[{"name":"gateway","transport":"http","ref":"http://127.0.0.1:18790/mcp"}]}'

# Inspect, fire out of band, tear down
agentproto cron list --json
agentproto cron run    <id>
agentproto cron remove <id>
```

## See also

- [`serve.md`](./serve.md) — the daemon that owns the scheduler
- [`sessions.md`](./sessions.md): the sessions `--harness` spawns and `--target-session` re-prompts
- [`policy.md`](./policy.md) — completion gates, the other way to drive work without watching it
