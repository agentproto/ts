# `agentproto sessions`

```text
agentproto sessions                                one-shot table dump
agentproto sessions --watch [--simple] [--no-color]
agentproto sessions --attach <id-or-name> [--no-color]
agentproto sessions --json                         JSON dump
agentproto sessions [list] [--q <text>] [--exclude-noise] [--label <exact>] [--cwd <dir>]
                       [--exclude-label-prefix <p>]...
                       [--exclude-label <l>]... [--exclude-kind <k>]... [--root-only]
                       [--parent <id>] [--updated-since <t>] [--started-since <t>]
                       [--status <s>] [--alive] [--limit <n>] [--fields <a,b>]
                                                   narrowed list, newest activity first
agentproto sessions --stats[=full] [--verbose] [--json] [--no-color]
                                                   per-session RAM / CPU / process counts
agentproto sessions show     <id-or-name> [--json]
                                                   one session's details and throughput
agentproto sessions speed    <id-or-name> [--json]
                                                   one session's measured throughput
agentproto sessions board    [--json] [--watch] [--all]
agentproto sessions start    <adapter> [--cwd <dir>] [--workspace <slug|path>]
                                        [--model <id>] [--base-url <url>]
                                        [--auth subscription|api-key]
                                        [--auth-token <token>]
                                        [--options-json <json|@file>]
                                        [--access-profile <ref>]
                                        [--worktree | --no-worktree]
                                        [--mode <id>] [--effort <level>]
                                        [--prompt <text>] [--agent <id-or-path>]
                                        [--label <text>]
                                        [--title <text>]
                                        [--slug <slug>]
                                        [--orchestrator | --orchestrator-json <json>]
                                        [--mcp-servers-json <json|@file>]
                                        [--sandbox <provider-or-json|@file>]
                                        [--hold-permissions]
                                        [--max-cost-usd <n>]
                                        [--cost-budget <spec>]
                                        [--turn-retry <spec>]
                                        [--attach] [--json] [--no-color]
agentproto sessions terminal [--preset <name>] [-- <argv...>]
                                           [--cwd <dir>] [--workspace <slug|path>]
                                           [--slug <slug> (alias: --name)] [--label <text>]
                                           [--cols <n>] [--rows <n>]
                                           [--attach] [--json] [--no-color]
agentproto sessions restart  <id-or-name> [--attach] [--json] [--no-color]
                                         [--model <id>] [--access-profile <ref>]
                                         [--prefer-native-terminal]
                                         [--auto-compact-at-tokens <n>]
                                         [--max-cost-usd <n>]
agentproto sessions switch-profile --from <profileRef> --to <profileRef>
                                           [--dry-run] [--include-dead] [--json]
agentproto sessions prompt   <id-or-name> --prompt <text> [--wait] [--interrupt]
                                           [--force] [--json]
agentproto sessions pin      <id-or-name> [--json]
agentproto sessions unpin    <id-or-name> [--json]
agentproto sessions mirror   <id-or-name> [--no-color]
agentproto sessions story    <id-or-name> [--json] [--no-color]
                                           [--source auto|native|daemon]
agentproto sessions export   <id-or-name> [--json] [-o <file>]
                                           [--source auto|native|daemon]
                                           [--harness <slug>] [--cwd <dir>]
agentproto sessions stop|kill <id-or-name> [--completed] [--outcome <verdict>] [--reason <text>]
                                           [--error-kind <kind>] [--next-step <text>]
                                           [--question <text>] [--note <text>] [--json]
agentproto sessions wait     <id-or-name>... [--until <event>] [--any]
                                           [--since <seq>] [--timeout <duration>]
                                           [--policy <policyId>] [--json]
agentproto sessions gc       [--older-than-days <n>] [--forget] [--json]
agentproto sessions gc       --retention [--dry-run] [--json]
agentproto sessions gc       --adapter-caches [--dry-run] [--json]
agentproto sessions continue-interrupted [--send] [--id <id-or-name>...]
                                           [--prompt <text>] [--json]
agentproto sessions queue    <id-or-name> [--force <n>] [--deliver <n>]
                                           [--drop <n>] [--json]
agentproto sessions inbox    <id-or-name> [--ack <msgId,...|all>] [--json]
agentproto sessions message  <id-or-name> "<text>" [--kind <kind>]
                                           [--urgency <tier>] [--json]
agentproto sessions checkpoint <id-or-name> [--note "<text>"] [--json]
agentproto sessions handoff  <id-or-name> --to <harness> [--model <id>]
                                           [--profile <ref>] [--note "<text>"]
                                           [--keep-source] [--dry-run] [--json]
agentproto sessions migrate  <id-or-name> [--sandbox <provider>] [--model <id>]
                                           [--profile <ref>] [--discard-uncommitted] [--json]
agentproto sessions report   [--since 12h] [--topN 5] [--json]
                                           fleet-wide stats over a start-time window
```

Browse and control the daemon's live sessions — terminals, agent CLIs,
generic commands — from any shell. Requires a running daemon
([`serve.md`](./serve.md) or [`daemon.md`](./daemon.md)).

## Discovery

Sessions discovers the daemon by trying candidates in this order — the
first live one wins:

1. `AGENTPROTO_DAEMON_URL` env var (token from
   `AGENTPROTO_DAEMON_TOKEN`, or looked up from a matching registry
   entry or `runtime.json` if unset):
2. `~/.agentproto/runtime.json`, only if its pid is still alive;
3. the central registry `~/.agentproto/daemons/<port>.json`, for the
   port declared in `config.json` (falling back to any other live
   entry);
4. each configured workspace's own
   `<workspace>/.agentproto/runtime.json` (written by `serve` at boot,
   without the token: it takes the token of the registry entry for its
   port; an older daemon also wrote it there).

A descriptor whose pid is dead is ignored, never trusted. The token
from whichever candidate wins is sent as Bearer on mutating routes:

```bash
AGENTPROTO_DAEMON_URL=http://127.0.0.1:18790 \
AGENTPROTO_DAEMON_TOKEN=<token> \
  agentproto sessions
```

When no daemon is found, the verb lists any **stale** `runtime.json`
files (PID dead) so you can clean them up:

```text
agentproto sessions: no daemon found.
  Start one with `agentproto serve` or set AGENTPROTO_DAEMON_URL.

  found 1 stale runtime.json file(s) (PID dead):
    /Users/me/code/proj/.agentproto/runtime.json  (pid=12345 · 2d old)

  these confuse discovery — delete them and re-run:
    rm /Users/me/code/proj/.agentproto/runtime.json
```

## Subverbs

### One-shot list

```bash
agentproto sessions
agentproto sessions --json
```

Prints a table:

```text
PIN ID         KIND       WORKSPACE  STATUS    AGE       COMMAND
●   ses_abc12  agent-cli  my-proj    running   3m        claude --print --output-format=json
    ses_def34  pty        my-proj    running   1m        bash
    ses_ghi56  agent-cli  my-proj    exited    1h        claude --print …
```

For a live session the `STATUS` column adds a presence badge and, where it
applies, a word: `◐` with a `waits: <label> +N` suffix for a session with
passive waits, `?` and `idle-awaiting` for an idle session flagged as awaiting
input, `◌` and `bg-unwatched` for pending background tasks with no wake-up
path, and `stalled` for a silent turn. The table ends with a totals line
(for example `3 sessions · 2 working · 1 idle`).

When any row carries a measured generation rate, an `OUT/S` column is inserted
before `STATUS`: tokens per second generated, the number `sessions speed` and
`sessions show` print. A daemon that never timed a turn omits the column, so
the table reads exactly as before.

### Narrowing a long list

On a busy daemon most rows are noise (review lanes, workflow stages, finished
one-shot commands). Every filter below is optional, filters AND together, and
the same names work on the CLI (kebab-case flags), `GET /sessions` (query
params) and the MCP `session_list` tool (arguments). Results come back newest
activity first, and the response carries `total` (the filtered count before
`limit`). The MCP `session_list` tool is bounded: an unpaged call returns at most
50 rows plus `truncated`, `total` and `nextCursor` (pass `limit` up to 200 and
`cursor` to page).

`GET /sessions` pages the same way: `?limit=N` returns the first N rows plus
`nextCursor` when more remain, and `?cursor=<nextCursor>` resumes (the token is
the one `session_list` hands out, so `pageAll` can walk either). Without
`limit` the list is not paged. The response is compressed (br or gzip, per
`accept-encoding`) and carries one ETag for every encoding; a matching
`if-none-match` answers 304.

The default `GET /sessions` row omits the live-only `availableCommands` table
(large, and only useful for a specific session). Add
`?fields=availableCommands` to the list query when you need it, or read the
per-session descriptor (`GET /sessions/<id>`), which always carries it. The
`?since=` delta view uses the same projection. A row with timing counters also
carries the derived `speed` block (the same one `session_list` reports); add
`?fields=speed` to project rows to just it.

| Filter | Meaning |
|---|---|
| `ids` | only these session ids (exact; string or list): the cheap read of known sessions. MCP also falls back to cold history when none is live |
| `q` | case-insensitive substring over id, name, label, title and cwd |
| `excludeNoise` | preset, see below |
| `excludeLabelPrefix` | drop sessions whose label starts with any of these (string or list), e.g. `review:`, `wf:` |
| `excludeLabels` | drop sessions whose label equals any of these exactly (same vocabulary as `session_follow`'s `exclude.labels`) |
| `excludeKinds` | drop `terminal` / `agent-cli` / `command` |
| `rootOnly` | only sessions with no parent (as in `session_follow`'s `selector.rootOnly`) |
| `parentSessionId` | only direct children of this session (id or name) |
| `updatedSince` | last activity (falling back to start) at or after this instant: ISO-8601 or relative `30m`, `24h`, `7d`, `2w` |
| `startedSince` | started at or after this instant, same formats |
| `label` | exact label match (case-insensitive) |
| `cwd` | only sessions whose working directory is this path or under it (boundary-aware prefix) |
| `includeCold` | MCP `session_list` and HTTP `GET /sessions`: also return sessions past the boot-history cap, read from their on-disk record (`cold: true`, terminal, `pid: null`). MCP also applies it automatically when `q` matches no live session |

`excludeNoise: true` drops exactly: sessions labelled `review:*` or `wf:*` (or
with origin `review` / `workflow`), and **ended** (`exited` / `killed`) one-shot
sessions that are `kind: "command"` or plain `terminal`s with no agent adapter.
It keeps running terminals, errored ones, agent sessions (including ended
ones) and agent TUIs such as `claude`.

```bash
agentproto sessions --q checkout --exclude-noise --limit 10
agentproto sessions --root-only --updated-since 24h --json
```

`--json` stays a bare array. A malformed `updatedSince` / `startedSince` is an
error (HTTP 400 `invalid_filter`), never a silently empty list. Filters can't
be combined with `--watch`.

Pinned sessions sort to the top and are marked with `●` in the `PIN`
column. Pinning is list-visibility only — it does not affect
keep-alive, the idle reaper, or notifications.

When any session was spawned inside a git worktree, a `WORKTREE` column is
inserted between `WORKSPACE` and `STATUS` showing the worktree's leaf directory
name. The full path and the worktree id are shown in the `--watch` detail pane
and in `--json`.

When any row has provenance, a `LAUNCHED BY` column is inserted between `AGE`
and `COMMAND`. It is derived at read time from fields the descriptor already
carries, with this precedence: a spawning session's id (`parentSessionId`),
else a known invoking session (`callerSessionId`), else the operator
(`operatorLabel`), else only the origin channel (`origin`). A session renders
as `session <id> (<label>)` when its parent is in the same list with a label,
`session <id>` without one, and gains ` via <origin>` when the channel is
known; the operator renders as `operator via <origin>`, and an origin-only row
as the origin itself. The cell is truncated at 40 characters, and a row with
nothing renders as `-` once the column is shown. This is a declaration, not an
authenticated fact: while caller identity is only observed (shadow mode), a
local process can name any session as its caller, so the text says who the
session claims launched it. The MCP `session_list` tool carries the same text on
each compact row as `launchedBy`.

A session whose worktree is still being provisioned reports `starting` plus
what it is doing: `starting queued #2` while it waits for a provisioning slot
(see [`worktree`](./worktree.md#provisioning-concurrency)), or `starting deps`
/ `starting setup` etc. once it holds one. `sessions show <id>` prints a
`provision:` line, and `--json` carries the full
`provisioning: { state, position, phase, startedAt }` object. Once a session's
worktree has its sources (from `sourcesFirst` or regular daemon provisioning),
the row carries `worktreePreparation: { sources, deps, typescript, message? }`,
each capability `queued` / `running` / `ready` / `failed` / `cancelled`; a
failed dependency installation keeps `sources: ready`, sets `deps: failed`, and
puts the next step in `message`. Run [`worktree wait`](./worktree.md#wait)
before a command that needs them.

### `board`

```bash
agentproto sessions board
agentproto sessions board --json
agentproto sessions board --watch
agentproto sessions board --all
```

At-a-glance status board: every session that SURVIVES the lineage collapse
below is assigned exactly one Badge sorted by attention-worthiness, with a
one-line summary header.

| Badge | Condition |
|-------|-----------|
| `AWAITING` | `awaitingInput` or `awaitingPermission` — needs a human |
| `BLOCKED` | `blockedOn` is set — wedged on a subagent, command, or inbox |
| `STALE` | Running, not busy, no `keepAlive`, idle past the 15-min reap-risk age — or `interrupted: true` (will never wake on its own) |
| `ACTIVE` | Running and busy (a turn is in flight) |
| `IDLE` | Running, not busy, not stale (young or `keepAlive: true`) |
| `COMMAND` | `kind: "command"` execution-log row (only visible with `--all`) |
| `ENDED` | Terminal status (`exited` / `killed` / `error`) — but see `--no-collapse-lineage` below: a restarted/continue-fresh'd/handed-over row's ENDED predecessor is hidden by default, not listed here |

Sort order (most-attention-worthy first): `AWAITING > BLOCKED > STALE > ACTIVE > IDLE > COMMAND > ENDED`.

| Flag | Description |
|------|-------------|
| `--all` | Include `kind: "command"` execution-log rows (same rows `command_list` returns). |
| `--json` | Emit the classified rows as JSON — includes the Badge plus every evidence field the rules read (`keepAlive`, `interrupted`, `continuedFrom`, `blockedOn`, `idleMs`, `costUsd` when usage exists). Cannot be combined with `--watch`. |
| `--watch` | Re-render every 2 s on a TTY (`q` to quit). On non-TTY stdout falls back to a single snapshot. |
| `--no-collapse-lineage` | Opt out of the default `collapseLineage` request (see below) and show every retired restart/continue-fresh/handover hop. |

By default the board requests `?collapseLineage=true` (see
[`session_list`'s `collapseLineage` filter](../../../packages/runtime/docs/mcp-tools/session_list.md#collapselineage)):
a session restarted repeatedly (a persistent brain, a PM) mints a fresh id
each time, and without this the board fills up with one `ENDED` row per
restart under the same label instead of staying glanceable. A row that is
still `running`/`starting` is NEVER hidden by this, even if another row's
lineage points at it.

### `--stats[=full]` (who is eating the host)

```bash
agentproto sessions --stats
agentproto sessions --stats=full        # same as --stats --verbose
agentproto sessions --stats --json
```

Samples the host process table once (`ps` on macOS and Linux, `/proc` when
Linux has no `ps`) and attributes every process to a session by descending
from the adapter pid the daemon already knows. No env scraping is needed for
a session whose pid is known. Rows are sorted by RAM:

```text
host: load 3.25 2.50 1.75 (12 cpus) | memory free 20.0 GB of 64.0 GB

ID          LABEL                               KIND       STATUS      RAM    CPU  PROCS  TOP
sess_big    gate-run                            agent-cli  running  2.0 GB  84.2%      9  vitest x4 1.5 GB, claude 400 MB
sess_small  docs                                agent-cli  running  300 MB   0.5%      2  claude 280 MB
sess_idle   -                                   terminal   ended         -      -      -
----------------------------------------------------------------------------------------------------
-           (daemon pid 100)                    daemon              150 MB   1.2%      1  node 150 MB
-           (worktree provisioning)             provision              0 B   0.0%      0
TOTAL       (sessions + daemon + provisioning)                      2.4 GB  85.9%     12

orphans: 1 agentproto-looking process group(s) with no live session (reported only, never killed)
PID  COMMAND     RAM   CPU  PROCS  AGE  SESSION    WHY
777  vitest   512 MB  0.0%      3   1d  sess_dead  adapter-config marker in command line
```

- **TOP** names the biggest command groups by RSS with normalized names
  (`pnpm install`, `vitest`, `tsc`, `tsup`, `esbuild`, `git`, `claude`,
  `node`, ...) instead of raw `node /long/path/...` command lines.
- **`(daemon)`** is the daemon process plus its own non-session children.
- **`(worktree provisioning)`** is work not yet attached to a session:
  daemon children (`pnpm install`, builds from `worktree.setup`) that started
  after an in-flight worktree provision began. In-flight provisions are listed
  beneath the row. This is a heuristic on start time; a daemon child that
  happens to start during a provision window is counted here too.
- **orphans** are processes owned by the same user that look agentproto-owned
  but belong to no live session: their command line (or, best effort, their
  environment) names a `~/.agentproto/adapter-config/<id>` path or
  `AGENTPROTO_SESSION_ID`, or references a killed session's adapter-config
  directory or worktree. Only reparented roots have their environment read
  (Linux `/proc/<pid>/environ`; macOS `ps -E`, which some setups blank out).
  They are **reported only, never killed**, and are not part of `TOTAL`.
  A marked process whose session is still live is folded into that session and
  shown as `(detached)` in the full view.
  Orphans are judged per daemon: on a host running several daemons, another
  daemon's sessions show up here because this daemon does not know them.
- **CPU** is the `%CPU` that `ps` reports: a kernel-averaged figure that lags
  a sudden spike, the same number you read off `ps`/`top`. It can exceed 100
  for multi-threaded work.
- **RAM** is resident set size, summed over the tree. Shared pages are
  counted once per process, so a tree of forked workers can over-report.
- The sample is cached for about 3 seconds and shared across the CLI, HTTP and
  MCP surfaces, so repeated calls cost one `ps`.

`--stats=full` (or `--stats --verbose`) adds one line per process under each
row: pid, command, RSS, CPU and elapsed time (capped at 12 per row).
`--json` prints the daemon's report as-is (see below). `--stats` cannot be
combined with `--watch`. A daemon started before this feature has no
`/sessions/stats` route; restart it to pick the route up.

MCP and HTTP expose the same data:

| Surface | Call |
|---|---|
| `session_list` / `agent_sessions_list` | `{stats: true \| "full"}` adds a `stats` object (`rssBytes`, `cpuPercent`, `procCount`, `topCommands`, `pid`, and `processes` for `"full"`) to each live row that has a pid. |
| `session_stats` | `{detail?: "summary" \| "full", fresh?: boolean}` returns the whole report: `host` (load average, free/total memory), labelled `sessions` sorted by RSS, `daemon`, `provisioning` (with `inFlight`), `orphans`, `totals`. |
| HTTP | `GET /sessions/stats?detail=summary\|full&fresh=true` |

A caller scoped to its own subtree sees only its own sessions; the
host-wide `daemon`, `provisioning` and `orphans` buckets are withheld.

When any session row carries a measured generation rate, the `--stats` table
also shows an `OUT/S` column (before `TOP`); an untimed daemon leaves it out.
The same rate is on the `speed` block of the session rows, so `--stats --json`
carries it.

### `show <id-or-name>`

```bash
agentproto sessions show ses_abc12
agentproto sessions show ses_abc12 --json
```

Prints one session's identity, status, kind/harness/model, provisioning state,
cwd and start/end time (plus any outcome block), with a `speed:` line —
generation, text and reasoning rates with the coverage behind the two timed
ones, and the share of turn time spent generating. A session whose turns were
never timed (or whose adapter reported no tokens) prints `not measured`, and a
category that was not measured reads `n.d.`, never `0`. `--json` attaches the
`speed` block to the descriptor when there is one.

### `speed <id-or-name>`

```bash
agentproto sessions speed ses_abc12
agentproto sessions speed ses_abc12 --json
```

Just the measured throughput, read-only from `GET /sessions/:id/usage` — the
same numbers `session_usage` reports, so the CLI adds no rate math of its own.
A session whose turns were never timed prints `not measured`; an unknown
session or a daemon that predates the usage route exits `2`.

```text
sess_abc12  anthropic/claude-sonnet-5
  speed:    45.6 tok/s out · 52.3 tok/s text (87% covered) · 12.4 tok/s reasoning (90% covered) · 31% of turn time generating
  walls:    2m10s generating · 1m35s in text · 12s in reasoning
  output:   5890 tokens out (1200 reasoning) · 14 turns
  time:     6m55s inside turns · 42 tool calls
```

`--json` prints the raw usage payload.

### `--watch` (3-pane dashboard, default)

```bash
agentproto sessions --watch
```

Alt-screen TUI: sessions list (left), detail pane with preview (right),
recent events strip, footer with keys. Polls `/sessions` every 2s and
subscribes to `/events` for live updates.

Keys:

| Key | Action |
|-----|--------|
| `↑` / `↓` / `j` / `k` | Move selection |
| `Enter` | Attach to selected (PTY-aware via `runAttach`) |
| `m` | Mirror (read-only attach; Ctrl-C exits cleanly) |
| `R` | Restart selected from history (works on exited/killed too) |
| `K` | Kill selected (POST `/sessions/:id/kill`) |
| `d` | Forget selected (DELETE `/sessions/:id`; exited/killed/error only) |
| `s` | Show the selected session's Story / conversation |
| `r` | Refresh now |
| `q` / `Ctrl-C` | Quit |

Non-TTY stdin degrades to a one-shot table dump.

### `--watch --simple`

```bash
agentproto sessions --watch --simple
```

The original flat-table picker — same keys minus the detail pane.
Smaller terminals, piping into a pager, or scripted screen-recording.

### `--attach <id-or-name>`

```bash
agentproto sessions --attach ses_abc12
agentproto sessions --attach claude-tui    # by name
```

Attaches to a session. PTY sessions get full bidirectional I/O;
non-PTY sessions get the SSE event stream (read-only). While
attached:

- **`Ctrl-] q`** — detach. Session keeps running on the daemon.
- **`Ctrl-C`** — PTY mode sends it to the child; SSE mode detaches.

### `start <adapter>`

```bash
agentproto sessions start claude-code --workspace my-proj --attach
agentproto sessions start claude-code --cwd ~/code --prompt "review the diff"
agentproto sessions start hermes --label "investigation" --json
```

POSTs `/sessions/agent`. Spawns a persistent agent-CLI session
managed by the daemon — survives the spawning shell and can be
reattached later.

| Flag | Purpose |
|------|---------|
| `--cwd <dir>` | Adapter working dir (absolute resolved). |
| `--workspace <slug\|path>` | Registered workspace to bind to (see [`workspace.md`](./workspace.md)): its slug, or a path inside it — resolved locally to the workspace slug. |
| `--model <id>` | Adapter model option. |
| `--base-url <url>` | Manifest `base_url` option (claude-code/claude-sdk) — injected as `ANTHROPIC_BASE_URL`. |
| `--auth-token <token>` | Manifest `auth_token` option — injected as `ANTHROPIC_AUTH_TOKEN`. |
| `--auth subscription\|api-key` | Deterministic billing-auth mode + inline credential for adapters that declare a subscription login (`authSubscription`) and/or an API-key provider in their manifest; any other adapter fails the spawn with `unsupported_auth_mode`. This is the *inline* billing selector; the first-class config axis is a **named auth profile** (`access.profileRef`) — see [Config axes](#config-axes-mcphttp). A mode that does not match the profile paying for the spawn (`--profile`, or a default preset) is refused with `access_profile_conflict`. |
| `--options-json <json\|@file>` | Object form of manifest-declared AIP-45 options; merged with `--base-url`/`--auth-token`/`--auth`/`--model`/`--effort` (discrete flags win on collision). |
| `--prompt <text>`, `-p` | Initial user turn. |
| `--agent <id-or-path>` | Load an AIP-42 `AGENT.md` as this spawn's defaults (prompt/persona/model/skills/tools). An id resolves to `<cwd>/.agents/<id>/AGENT.md`; a value ending in `.md` or containing a `/` (but not an `@owner/…` id) is treated as an explicit `AGENT.md` path instead. HTTP twin: the `agent` body field on `POST /sessions/agent` (the MCP `agent_start` tool takes the same field); `agentId`/`agentPath` remain as legacy aliases. The CLI flag takes an id or a path only; a role name (`executor`, `supervisor`, a pack role) is passed through the `agent` body field of the HTTP route or the MCP tool. |
| `--label <text>` | UI label for this session. |
| `--title <text>` | Display title (auto-derived fallback) for this session. |
| `--slug <slug>` | Addressable slug for this session (letters, digits, `-`, slugified). Same collision rule as `sessions terminal --slug`: a live session already holding it makes this one `-2`, `-3`, …; a stopped session's handle is reused. HTTP twin: the `slug` body field on `POST /sessions/agent`. To rename afterwards, use `session_rename` (`newSlug`) or `PATCH /sessions/:id` (`slug`); a rename never bends the slug and is refused when another session, live or stopped, holds it. |
| `--orchestrator` | Make this child a scoped **orchestrator** — the daemon mounts a scoped sub-gateway into the session so it can spawn + supervise its own sub-agents. |
| `--orchestrator-json <json>` | Object form of the above: `{"tools":[…],"maxDepth":N,"maxChildren":N}`. Wins over `--orchestrator` when both are passed. |
| `--mcp-servers-json <json\|@file>` | Inject MCP servers (`AcpMcpServer[]`) into the session — inline JSON array, or `@path` to read it from a file. |
| `--sandbox <provider-or-json\|@file>` | Spawn inside an isolated sandbox box instead of the local host. Pass a provider slug (e.g. `e2b` or `box`, configured via `setup_sandbox_provider`) or an inline AIP-36 `SandboxDefinition` JSON object (optionally with `{"reuse":"<sandboxId>"}` for reconnect). `@file` reads the slug or JSON from a file. Mirrors `agent_start.sandbox`. |
| `--access-profile <ref>` | Bill this spawn through a named auth profile (CLI twin of `agent_start`'s `access.profileRef` — pin endpoint + credential, never silently the default). Overrides the daemon's default profile. See [Config axes](#config-axes-mcphttp). |
| `--worktree` | Isolate this spawn in its own git worktree (auto-minted slug/branch on `origin/main`) regardless of the daemon's `worktrees.isolation` policy. Mirrors `agent_start.worktree=true`. |
| `--no-worktree` | Spawn in cwd directly, overriding an isolation policy that would otherwise isolate. Mirrors `agent_start.worktree=false`. |
| `--mode <id>` | Manifest-declared posture mode id applied at spawn (e.g. claude-code `plan`, codex `read-only`). Mirrors `agent_start.mode`. |
| `--effort <level>` | Reasoning effort — `low\|medium\|high\|xhigh\|max\|ultracode`, calibrated per model. Mirrors `agent_start.effort`. |
| `--hold-permissions` | Start in **permission-hold mode**: every tool-permission request the agent raises is parked in the cross-session inbox instead of auto-answered. Approve/deny with [`permissions.md`](./permissions.md). |
| `--max-cost-usd <n>` | HARD spend ceiling in USD for this session: the daemon kills the session at the next turn-end once cumulative cost exceeds `n`. A positive number; rejected client-side if non-numeric or ≤ 0. The ceiling covers the whole chain: restarts and fresh continuations keep it, with what was already spent. When it stops a session, the parent session is told the total spent and how to raise it. To raise it, `sessions restart <id> --max-cost-usd <total>` sets a new ceiling for the total and resumes the conversation. A plain restart or fresh continuation asked for by you or by the parent session (`sessions restart`, `session_restart`, `session_continue_fresh`) grants the same amount again, counted from there. Nothing else does: a daemon restart, a cron job, a follow, a restart after a crash or a prompt keeps the spend already made. Mirrors `agent_start.maxCostUsd`. |
| `--cost-budget <spec>` | Windowed governance cap that **never kills** the session — raises a notification when the window's cumulative cost exceeds the cap, leaving the decision to an orchestrator or human. Two spellings: compact `<usd>:<window>[:<scope>]` (e.g. `20:5h:profile`, `15:7d`) or full JSON `{"maxCostUsd":20,"window":"5h","scope":"session"}`. `scope` is `session` (default) or `profile`. Mirrors `agent_start.costBudget`. |
| `--turn-retry <spec>` | Retry a turn that failed on a transient provider error: after an exponential backoff the daemon re-sends the same session a short continuation prompt. **On by default** for executor-role and `--sandbox` spawns (rate-limit, upstream-5xx, no-output-stall; 6 retries — supervisor spawns stay opt-in, and `turnRetry: null` / an empty `on` opts out). `<spec>` is `all`, `off` (explicit opt-out), a comma list of classes (`rate-limit,upstream-5xx,no-output-stall`), or a JSON object (`{"on":["rate-limit"],"maxRetries":3,"baseDelayMs":5000,"factor":2,"maxDelayMs":60000}`). Add `"action":"migrate"` (with `"maxMigrations":2`, the migration cap) to move a SANDBOX session to a fresh box — new IP, same work branch — instead of re-prompting the current one; a non-sandbox session or a spent cap falls back to the retry above. Never retries an interrupt, kill, cost stop, 401/402/403, or a turn that already made a side-effecting tool call (unless `"retryAfterToolCalls":true`). Add `"rotate":[{"model":"opencode/big-pickle"}]` (plus optional `rotateOn`, `cooldownMs`) to switch to the next non-cooling model on a rate-limit or stall instead of retrying the throttled one; a free OpenCode model may only rotate to free ids. Add `usage-limit` (or its AIP-46 name `quota-exhausted`, an alias resolved to `usage-limit`) to the classes (explicit opt-in, not part of `all`) to also react to a provider usage cap: no backoff retry, it rotates, falls back, or (with `"action":"migrate"`) moves a sandbox session to a fresh box. Mirrors `agent_start.turnRetry`; see [`agent_start`](../../../packages/runtime/docs/mcp-tools/agent_start.md#turnretry). |
| `--attach` | Attach immediately after spawn. |
| `--json` | Emit the session descriptor as JSON instead of a friendly line. |

There is no `--role` / `--prompt-append` flag on this verb today —
spawn-time role gating (whether this child may itself delegate, and
to whom) is MCP/HTTP-only: the `agent_start` MCP tool's `role` /
`promptAppend` fields, or the same fields on the `POST /sessions/agent`
body. See [`concepts/roles.md`](../concepts/roles.md).

#### Session identity env

Every process the daemon spawns on a session's behalf — an agent-CLI adapter
(this verb), a `terminal -- <argv...>` PTY, or a `command_execute` /
cron `kind:"command"` shell command — gets these identity env vars set into
its own process environment. `AGENTPROTO_SESSION_ID` and `AGENTPROTO_WORKSPACE_SLUG`
are always present; `AGENTPROTO_SESSION_TOKEN_FILE` and `AGENTPROTO_PARENT_SESSION_ID`
only in the cases their rows name:

| Var | Value |
|---|---|
| `AGENTPROTO_SESSION_ID` | The spawned session's own id (`sess_…`) — the same id `session_list`/`agent_sessions_list` show for it. |
| `AGENTPROTO_WORKSPACE_SLUG` | The workspace slug the session resolved to (`"default"` when none). |
| `AGENTPROTO_SESSION_TOKEN_FILE` | Path of an owner-only file holding the session's identity token, its id and the daemon port. Present on local (not sandboxed) claude-code and hermes sessions started by spawn, restart, lazy resume or continue-fresh, when `defaults.identity.sessionTokens` is not `"off"`. The CLI reads it to prove the session to the daemon; the token itself is never in the environment. |
| `AGENTPROTO_PARENT_SESSION_ID` | The id of the session that spawned this one. Present only for nested agent-CLI children; lets a child report back via the `message_parent` MCP tool without a registry round-trip (see [Messages between sessions](#messages-between-sessions)). |

A hook, script, or tool a session shells out to can read these to report
back, tag telemetry, or spawn a further child with `parentSessionId` set to
its own id — closing the loop for e.g. a `git push` hook that spawns a
reviewer session and wants it nested under the session that triggered it.

These are set **last**, after any other env the spawn composes (manifest
defaults, billing-auth, a caller-supplied `env` on `POST /sessions` or
`POST /sessions/terminal`) — a caller can never override or forge them, and
a session never inherits a value from the daemon's own process env. Every
spawn — including a resumed/restarted one — gets its own freshly minted id;
`session_restart` mints a new id (see `resumedFrom` on the descriptor for
lineage back to the prior one), while the daemon's own crash/restart-time
lazy resume revives the same descriptor row and so keeps the same id.
`label`/`name` are deliberately not carried into env — they're optional,
mutable, and absent on most sessions; look one up via
`AGENTPROTO_SESSION_ID` + `session_list` instead.

#### Implicit spawn deduplication

`agent_start` deduplicates spawns by default. When a spawn has a `label` and no
explicit `idempotencyKey`, the daemon derives an implicit key from the label
plus a hash of the initial `prompt`; a repeat with the same adapter, cwd, and
key within ~2 minutes returns the existing session instead of forking a second
one. Unlabelled spawns are never deduped, so deliberate parallel fan-out into
one cwd is still safe.

Control the policy with the `spawn.dedupe` config field or the
`AGENTPROTO_SPAWN_DEDUPE` env var:

- `"always"` (default) — derive an implicit key whenever a label is present.
- `"on-request"` — only an explicit `idempotencyKey` dedupes (pre-default behaviour).

Over MCP/HTTP, pass `dedupe: false` on a single spawn to opt out regardless of
the policy. `session_restart` always mints a new session id and is unaffected.

#### Orchestrator & `mcpServers`

`--orchestrator` and `--mcp-servers-json` reach the same spawn capability as
the `agent_start` MCP tool: the CLI, the HTTP route (`POST /sessions/agent`),
and MCP all delegate to one shared spawn path, so any surface can start an
orchestrator-enabled or `mcpServers`-injected session.

```bash
# Scoped orchestrator — the child can spawn + supervise its own sub-agents
agentproto sessions start claude-code --orchestrator --workspace my-app --attach

# Bound it: at most 2 levels deep, 3 concurrent children
agentproto sessions start claude-code \
  --orchestrator-json '{"maxDepth":2,"maxChildren":3}'

# Inject MCP servers (here: mount the daemon's own gateway into hermes)
agentproto sessions start hermes \
  --mcp-servers-json '[{"name":"agentproto","transport":"http","ref":"http://127.0.0.1:18790/mcp"}]'
```

Both are parsed and validated client-side **before** the daemon round-trip:
malformed JSON, a non-array `--mcp-servers-json`, or an unreadable `@file`
fail fast with exit `2`. `--orchestrator` requires a daemon started with the
scoped orchestrator sub-gateway wired (the default for `agentproto serve`);
otherwise the route returns `501`.

#### Permission hold mode (`--hold-permissions`)

By default a spawned agent's tool-permission requests (Write, Bash, …) are
auto-answered in the driver so the turn never blocks. With
`--hold-permissions` each request is instead **surfaced and parked** in the
daemon's cross-session inbox — the agent's turn blocks until a human or
orchestrator approves or denies it:

```bash
agentproto sessions start claude-code --workspace my-app --hold-permissions
# … the agent tries to Write a file …
agentproto permissions ls                 # see what's held, across every session
agentproto permissions approve <id>       # unblock (allow-once)
agentproto permissions approve <id> --always   # allow-always, if offered
agentproto permissions deny <id>          # reject
```

Same capability over MCP (`agent_start { permissionHold: true }` +
`permissions_list` / `permissions_respond`) and HTTP
(`POST /sessions/agent { permissionHold: true }`, `GET /permissions`,
`POST /permissions/:id`). A held session renders with a `!` badge in `--watch`.
`GET /permissions/grants` (read-only) reports the effective grants the
messaging switches and `allowPromptFrom` derive, plus a `delegation` field
with the AIP-46 delegation gate's mode and counters (see
[`roles.md`](../concepts/roles.md#delegation-gate)). See
[`permissions.md`](./permissions.md) for the full inbox verb. ACP adapters
only (e.g. claude-code); adapters with no permission surface ignore the flag.

#### Sandbox

`agent_start` (and the `--sandbox` CLI flag above) boot the session inside
an isolated cloud sandbox instead of the local machine, via a pluggable
`SandboxProvider` (e2b's Firecracker microVMs ship today —
`@agentproto/sandbox-e2b`). The daemon boots the box, starts its own
sub-daemon inside it, and proxies the session's turns back over that box's
MCP endpoint (`SandboxAgentSessionProxy`) — from the outside it behaves like
any other session. Closing the session **kills** the box by default (AIP-36
lifecycle). A `reuse` boot or a spec with `lifecycle.pause_after_idle` pauses
it instead, so it stays reattachable via `agentproto sandbox attach` or
`sandbox.reuse`; `lifecycle.destroy_on` always kills. A box created with
`sandbox.config.retain: true` (e2b) is paused on teardown and GC and kept with
no paused expiry (see
[`config.md`](./config.md#sandbox-idle-reap)); `agentproto sandbox protect
<sandboxId>` records the same protection for an existing box. When other
sessions are still attached to the same shared box, closing one session only
**detaches** it: the box keeps running for the survivors, and only the last
session to close tears it down (or pauses it when retained).

Reachable via the `--sandbox` flag (CLI), the MCP `agent_start` tool's
`sandbox` field, or `POST /sessions/agent`. Companion MCP tools:
`list_sandbox_providers` (see what's configured) and
`setup_sandbox_provider` (register credentials for one).

#### `commandSandbox` (MCP/HTTP only — no CLI flag yet) — NOT the same thing as `sandbox`

**Do not confuse this with `sandbox` above.** `sandbox` boots a whole SEPARATE
machine/box and runs the session there. `commandSandbox` is a completely
different, much smaller mechanism: it wraps the adapter's OWN spawned
process on THIS host — the same argv `agent_start` would have run anyway —
through an OS-level confinement backend (macOS Seatbelt / Linux bubblewrap,
`@agentproto/command-sandbox`, the same backends `command_execute` already
uses). It denies the adapter's process tree filesystem access outside the
session's `cwd`, confinement an ACP permission seam can never give you since
it only sees tool calls the adapter chooses to report, not what an
in-process Bash actually touches. The two fields are independent — set
either, both, or neither; `commandSandbox` is ignored for a `sandbox` spawn
(the box's own daemon would need to apply it itself).

Values: `"off"` (default — unconfined, unchanged behaviour), `"workspace"`
(deny reads/writes to `$HOME` outside the workspace — protects `~/.ssh`,
`~/.aws`, credentials, …; network stays allowed), `"strict"` (`"workspace"`
+ deny all network). `"workspace"`/`"strict"` FAIL the spawn outright if no
backend is installed for the platform (macOS needs `sandbox-exec`, Linux
needs `bwrap`) — it never silently falls back to running unconfined.

A workspace can set this persistently instead of passing it on every
`agent_start` call, via the `adapterSpawn` key of `.agentproto/
command-sandbox.json`:

```json
{
  "mode": "off",
  "adapterSpawn": {
    "mode": "workspace",
    "extraReadPaths": [],
    "extraWritePaths": [],
    "network": "allow"
  }
}
```

Note the top-level `mode` (read by `command_execute`) and `adapterSpawn.mode`
(read for the adapter-spawn axis above) are DELIBERATELY separate keys in the
same file, not one shared setting — a misconfigured `command_execute` jail
breaks one shell command; a misconfigured adapter-spawn jail breaks the
WHOLE session for as long as the adapter runs, a strictly bigger blast
radius that needs its own explicit opt-in. An explicit `agent_start.
commandSandbox` call always overrides the file. `AGENTPROTO_ADAPTER_COMMAND_SANDBOX_MODE`
is the env-var escape hatch for the adapter axis (mirroring
`AGENTPROTO_COMMAND_SANDBOX_MODE` for `command_execute` — the two vars are
also separate, on purpose).

#### Config axes (MCP/HTTP)

A session's behaviour is configured along a fixed set of **axes** — the unified
surface that replaces the older overloaded `mode` concept. Each is set at spawn
(`agent_start` / `POST /sessions/agent`) and, where it can apply live, switched
mid-session:

| Axis | What it controls | Values |
|------|------------------|--------|
| `model` | route-identity ref | `[route:]vendor/product[:pin][@route]` |
| `effort` | reasoning/compute budget | `low\|medium\|high\|xhigh\|max\|ultracode` |
| `access` | a **named** auth profile (`access.profileRef`), not an inline token | profile ref eligible for the resolved (adapter × route) |
| `route` | endpoint/gateway rail | `anthropic\|openrouter\|requesty\|…` |
| `posture` | what the agent may **do** | `default\|plan\|accept-edits\|bypass\|read-only` (or a raw harness mode id) |
| `contextProfile` | what enters context | `full\|lean\|…` |

**Live switches** — best-effort, mid-session, no restart. Each returns
`{applied:false, reason}` (rather than throwing) when the running adapter can't
apply it live:

- `agent_set_model { sessionId, model }`
- `agent_set_effort { sessionId, effort }`
- `agent_set_posture { sessionId, posture }`

An axis that can't switch live (e.g. `requires-restart`) can be re-applied
through [restart-with-override](#restart-id-or-name). `posture` supersedes the
legacy `mode`/`--auth`-only framing for "what the agent may do" and "which
wallet pays"; use `catalog_models` (see [`models.md`](./models.md)) to discover
which `(model, route)` pairs are actually runnable given the configured auth
profiles.

### `terminal -- <argv...>`

```bash
agentproto sessions terminal --slug claude-tui --attach -- claude
agentproto sessions terminal -- bash
agentproto sessions terminal --cols 120 --rows 30 -- htop
```

POSTs `/sessions/terminal`. Spawns a PTY-backed session running the
literal `<argv>`. The `--` separator is canonical — everything after
it is forwarded verbatim to the spawn, including flags that would
otherwise be eaten by the verb's parser.

| Flag | Purpose |
|------|---------|
| `--cwd <dir>` | Spawn cwd. |
| `--workspace <slug\|path>` | Registered workspace slug, or a path inside one. |
| `--slug <slug>` | Stable session slug (alphanumeric + `-`); used as an alias for attach/stop/restart. A slug held by a live session gets `-2`, `-3`, …; the handle of a stopped session is reused. |
| `--name <slug>` | Older alias of `--slug`. Giving both with different values is an error. |
| `--label <text>` | UI label. |
| `--cols <n>` / `--rows <n>` | Initial PTY dimensions. Default: current terminal size, fallback `80x24`. |
| `--attach` / `--json` / `--no-color` | As above. |

`node-pty` must be installed for PTY routes to work; without it, the
daemon returns 501 and this verb fails.

### `restart <id-or-name>`

```bash
agentproto sessions restart claude-tui
agentproto sessions restart ses_abc12 --attach
agentproto sessions restart ses_abc12 --max-cost-usd 60
agentproto sessions restart ses_abc12 --model anthropic/claude-opus-4-8
agentproto sessions restart ses_abc12 --model opencode/deepseek-v4.1-flash-free --access-profile work
```

Looks up the (possibly historical) descriptor and spawns a new
session of the same shape. For agent-CLI sessions, attempts to resume
the conversation via the prior adapter session id; falls back to a
fresh shape when the adapter reports the id is unknown ("session
killed too early to persist"). The banner reports which path was
taken: `(resumed via claude --resume from ses_abc12)` or
`(fresh — resume not available)`.

`--model` and `--access-profile` keep the model, billing profile and
lineage when restarting: the CLI routes agent restarts through the
daemon so those spawn fields survive. Both require an agent-cli
restart (a PTY/command restart with them exits non-zero). A restart
carrying either flag re-resolves auth like any other config change.

**Sessions the daemon no longer holds.** A session missing from the daemon's
in-memory registry is restarted from its disk sidecar
(`sessions/<id>/index.json`) and the conversation link index, resuming the
adapter conversation. The response carries
`coldRestore: { from: "disk", notRestored: [...] }` naming what the disk could
not give back (mounts always; other settings for a sidecar written by an older
version), and the CLI prints it. A session on disk with no recorded
conversation id answers `409 cold_session_not_resumable`; one unknown
everywhere still answers 404.

**Restart-with-override (MCP/HTTP).** The `session_restart` MCP tool (and the
`POST /sessions/:id/restart` route) accept per-axis overrides — `model`,
`effort`, `posture`, `route`, `access.profileRef`, and `contextProfile` (plus a
legacy `mode`). An omitted axis is carried forward from the prior session; an
axis set here wins. A restart carrying **any** override is treated as a config
change: it re-resolves auth and takes the forced agent-resume path (bypassing
the PTY-native `claude --resume` branch, which can't re-resolve billing or apply
an axis). This is the way to apply an axis that a [live switch](#config-axes-mcphttp)
reported as `requires-restart`. Only agent-CLI sessions have axes to override —
a PTY/command restart with overrides is rejected `400`.

**Cost ceiling.** `--max-cost-usd <n>` sets a new ceiling for everything the
session has spent, earlier restarts and fresh continuations included, and resumes
the conversation. An amount that is not above what was already spent is refused.

**Auto-compact threshold.** `--auto-compact-at-tokens <n>` sets the ABSOLUTE
context threshold (tokens) at which an idle session is compacted automatically
(clamped to 600000 max; `0` disables). Same semantic as
`contextSettings.autoCompactAtTokens` (alias `contextContinuity.autoCompactAtTokens`) in [`../reference/config-schema.md`](../reference/config-schema.md) / the
`agent_start` spawn field, but stamped onto this session's config for the
restart's lifetime. The HTTP restart route accepts the whole block as `contextSettings` (or the alias
`contextContinuity`) and overlays it, key by key, on the session's prior policy.

**Sandbox sessions whose box is gone.** Restarting a [sandbox](#sandbox)
session whose box died boots a fresh box instead of failing. The clone source
is the workspace's registered `remote`, or, when none is set, the checkout's
git `origin` (public repos only, cloned anonymously and read-only; never
saved to `workspaces.json`). With a recorded `wt/<slug>` work branch the new
box checks it out again (pushed commits plus the uncommitted-work snapshot
from `agentproto-checkpoint/<branch>`); without one it starts from the
workspace's base branch on a new work branch. A workspace with no usable git
source is checkpointed to the host as a size-capped (50 MiB) tarball at turn
end and teardown, and the restart extracts it. When the restart cannot
proceed the error says what is missing and how to fix it, e.g.
`agentproto workspace remote set <slug> --url … --token-stdin`.

**Sandbox sessions whose box is still alive.** Restarting one re-attaches the
adapter's own conversation inside that box (the box daemon resumes the prior
in-box session) instead of starting blank. When the box no longer knows the id
or the session is not resumable, it falls back to a fresh in-box spawn plus the
transcript digest, as before.

### `prompt <id-or-name>`

```bash
agentproto sessions prompt claude-tui --prompt "check the PR comments"
agentproto sessions prompt claude-tui --prompt "stop and fix this" --interrupt
agentproto sessions prompt claude-tui --prompt "one more thing" --wait
```

POSTs `/sessions/:id/prompt` to send a follow-up message into an
already-running session. Default is fire-and-forget and queued behind any
in-flight turn — the reply is not printed; read it back with
[`story`](#story-id-or-name) or [`export`](#export-id-or-name).

Over HTTP, the blocking form answers `200` once the prompt was delivered and
its turn is over, even when the turn itself failed. The body then carries
`turnError: { message, detail? }`: check it, not only the status.

| Flag | Purpose |
|------|---------|
| `--prompt <text>`, `-p` | Message to send (required). |
| `--wait` | Block until the turn this prompt starts has drained. Exits 1 when that turn ended in an error. |
| `--interrupt` | Cancel the in-flight turn and dispatch immediately instead of queuing. |
| `--force` | Jump the prompt queue (only meaningful without `--wait`). |
| `--json` | Emit the raw server response as JSON. |

### `pin <id-or-name>` / `unpin <id-or-name>`

```bash
agentproto sessions pin claude-tui
agentproto sessions unpin ses_abc12
```

POSTs `/sessions/:id/pin`. A pinned session sorts to the top of the
`sessions` table and the VS Code "Pinned" group, marked with a `PIN`
indicator. A pinned session is never stopped by the idle reaper
(pinned means never stopped). Pinning does not set keep-alive and sends no
notification. Unpin it to make it reapable again.

### `POST /sessions/:id/archive` (HTTP)

```bash
curl -X POST http://127.0.0.1:<port>/sessions/ses_abc12/archive
```

HTTP twin of the `session_archive` MCP verb, placed next to `/pin` for
clients that only speak HTTP (e.g. a UI archiving its own throwaway
sessions). Hides a **terminal** session (exited/killed/error) from the
default `GET /sessions` list; the transcript stays readable and
`?includeArchived=true` still returns it. Returns
`{ ok, sessionId, archived: true, archivedAt }`. A session that is still
running/starting is refused with `409 session_not_terminal` (kill it first),
and an unknown id is `404 session_not_found`. Archiving an already-archived
session is a no-op `200`.

### `mirror <id-or-name>`

```bash
agentproto sessions mirror claude-tui
```

Read-only attach. For PTY sessions: bytes flow daemon → stdout only;
stdin stays in your shell's normal state and `Ctrl-C` cleanly exits
this Node process without touching the underlying PTY. For non-PTY
sessions: same as `--attach`.

Dead sessions (exited/killed/error) print a hint pointing at
`restart`; the WS upgrade would only return a confusing close 1011
mid-stream.

### `story <id-or-name>`

```bash
agentproto sessions story ses_abc12
agentproto sessions story claude-tui --json
agentproto sessions story ses_abc12 --source daemon
```

CLI parity for the `agentproto_session_story` MCP App: parses the session's
transcript and renders it as chapters/steps (a human-readable narrative of
what the agent did) instead of raw events. Takes the same `--source
auto|native|daemon` backend selection as `export` above. `--json` emits the
structured `{ sessionId, adapter, chapters, steps }` shape instead of the
rendered terminal view.

### `export <id-or-name>`

```bash
agentproto sessions export ses_abc12
agentproto sessions export claude-tui --json -o transcript.json
agentproto sessions export ses_abc12 --source daemon
```

GETs `/sessions/:id/export` — renders a clean transcript from the
session's structured history (see
[concepts/session-transcripts.md](../concepts/session-transcripts.md)
for what's captured and where). Works on stopped sessions as well as
running ones.

| Flag | Default | Purpose |
|------|---------|---------|
| `--json` | markdown | Emit the raw `ExportedSession` JSON instead of rendered markdown. |
| `--output <file>`, `-o` | stdout | Write to a file instead of stdout. |
| `--source <auto\|native\|daemon>` | `auto` | Which backend to read. `auto` prefers the adapter's own native store (claude-code JSONL, hermes SQLite) and falls back to agentproto's `events.jsonl` capture when there isn't one or it can't be read; `native`/`daemon` force one and surface its own error instead of falling back. |
| `--harness <slug>` | from registry | Override the harness slug: required with `--source native` when exporting a raw harness-native id that isn't in the registry. `--adapter` is a deprecated alias of `--harness`: it still works and prints a deprecation line on stderr. |
| `--cwd <dir>` | from registry | Override the working directory — required for a claude-code native export when the session isn't in the registry (used to locate the JSONL file). |

The `/sessions/:id/export` route accepts the same `format`
(`markdown`|`json`), `source`, `adapter`, and `cwd` as query params.
On failure it responds `{error: "export_failed", message, sessionId,
adapter}` — `404` when the session/adapter/store couldn't be found at
all, `422` for any other export error (e.g. a native store that
failed to parse). `--source` values other than `auto`/`native`/`daemon`
are rejected client-side by the CLI (exit `2`) before any request is
made.

### `stop <id-or-name>` (alias `kill`)

`kill` is an alias of `stop`: same options, same behaviour. An unknown `sessions` subcommand exits `2` with `unknown subcommand <x>, did you mean <y>?` on stderr (or the list of valid subcommands when nothing is close).

```bash
agentproto sessions stop ses_abc12
agentproto sessions stop claude-tui --json
agentproto sessions stop ses_abc12 --outcome failed --error-kind quota \
  --reason "usage limit hit mid-run" --next-step "re-run on another profile"
```

POSTs `/sessions/:id/kill` — sends SIGTERM to the child. Idempotent
on already-dead sessions (reports "not running"; exit `1`).

A manual stop can record an outcome, the same record the session steward's
`act` writes: `--outcome done|failed|abandoned|needs-input` is the verdict,
`--reason` the free-text why, `--question` the open question (for
`needs-input`), `--error-kind quota|upstream|timeout|crash|logic|none`,
`--next-step` what should happen next, `--note` a short note. The detail
fields are stored on the session (`outcome.reason`, `outcome.errorKind`, …,
`outcome.by: "user"`) and shown by `sessions show`. `--completed` tags the stop as
"completed" (it conflicts with an `--outcome` other than `done`). On an already-ended session the same flags relabel its
outcome instead of erroring.

### `wait <id-or-name>...`

```bash
agentproto sessions wait ses_abc12
agentproto sessions wait ses_abc12 --until turn-end --timeout 5m
agentproto sessions wait ses_abc12 --until turn-end --since 0 --timeout 5m
agentproto sessions wait ses_abc12 ses_def34 --until turn-end --timeout 5m
agentproto sessions wait ses_abc12 ses_def34 --until turn-end --any
agentproto sessions wait --policy pol_abc12 --timeout 2m
```

Blocking long-poll: blocks the caller until the session fires a lifecycle
event or the timeout expires. Chains calls across the daemon's ~55s
per-call ceiling so the CLI-side timeout can be arbitrarily long. With
several ids it waits concurrently for all of them, or for the first real
match with `--any`; the `--timeout` budget is shared across the fan-out
(one deadline for every id, not a fresh budget per id). In `--policy` mode
at most one session id may be given and it is ignored; more than one is a
usage error (exit `2`).

With `--any`, only exit code `0` (a real match) settles the group. A
sibling that times out (`2`), is not found (`3`), produces an empty/errored
turn (`4`), or is idle (`5`) is remembered and the wait keeps blocking for
the others. Those remembered outcomes are surfaced only if every sibling
fails too, or the shared `--timeout` budget runs out. Sibling waits are
aborted only after a real match.

This is the scriptable equivalent of the `session_monitor` MCP tool, but
without the 49s MCP constraint — prefer it when you have shell access.

| Flag | Default | Description |
|------|---------|-------------|
| `--until <event>` | `any` | Which lifecycle event to wait on: `turn-end`, `awaiting-input`, `exited`, `any`. |
| `--any` | `false` | With several session ids, return as soon as one of them really matches (exit `0`). Non-zero outcomes are remembered and only surfaced if every sibling fails or the shared budget runs out. |
| `--since <seq>` | none | Event-ring cursor. Replays matching events after `seq` before blocking. Use `--since 0` from a spawn-then-wait caller when the first turn may end before this process starts; without a cursor the daemon cannot distinguish that turn-end from stale history and the CLI's idle pre-flight exits 5. |
| `--timeout <duration>` | `60s` / `15m` | Total wait budget, shared by every id in a multi-id wait. Duration string: `500ms`, `30s`, `5m`, `2h`. Bare integers under 1000 are rejected as ambiguous (`3000` → "did you mean 3000ms or 3s?"). Default is `60s` without `--until`, `15m` with `--until` (agent turns commonly run 5-20 minutes). |
| `--policy <policyId>` | - | Wait on a completion policy instead of a session event. Long-polls `GET /policies/:id/wait` until the policy leaves `watching`/`gating`/`queued`/`nudging`/`acting`. When set, at most one positional `<id-or-name>` is accepted and ignored; extra positionals are a usage error. |
| `--json` | `false` | Machine-readable output. Suppresses the up-front "waiting up to…" banner; the matched result includes `timeoutMs` and `timeout` fields. With several ids it emits one aggregate document (see below) instead of one document per id. |

#### Multi-id `--json` shape

A single id keeps the historical output: the matched/idle/timeout object
itself, printed on its own (byte-identical to earlier releases). With two
or more ids, `--json` prints exactly one JSON document so
`JSON.parse(stdout)` works:

```json
{
  "results": [
    { "idOrName": "ses_abc12", "event": "turn-end", "sessionId": "ses_abc12", "status": "running", "timeoutMs": 300000, "timeout": "5m" },
    { "idOrName": "ses_def34", "event": "turn-end", "sessionId": "ses_def34", "status": "running", "timeoutMs": 300000, "timeout": "5m" }
  ],
  "mode": "all"
}
```

`results` has one entry per id, in the order the ids were given. Each entry
is the same object the single-id path would print for that session (matched
result, `idle: true`, or `timedOut: true`), plus `idOrName`; an id that
failed before producing a result (for example an unknown session) appears
as `{ "idOrName": "...", "exitCode": 3 }`. Under `--any`, ids still waiting
when a match settled the group appear as
`{ "idOrName": "...", "aborted": true }`. `mode` is `"all"` or `"any"`.


Before blocking, the CLI prints its interpreted budget to stderr
(`waiting up to 5m (300000ms) for turn-end on ses_abc12…`) so a units
mistake is caught immediately — the incident this module exists for was a
`--timeout 3000` that was meant as 3000 seconds, not 3000ms.

#### Exit codes

| Code | Meaning |
|------|---------|
| `0` | Condition met (session event matched, or policy reached `done`/`awaiting-ack`). |
| `2` | Timeout expired, usage error, or policy `blocked`/`cancelled`. |
| `3` | Session/policy not found, or daemon unreachable. |
| `4` | The matched turn-end was a silent no-op — `empty: true` (zero assistant output, zero tool calls) — or ended with `reason: "error"` (the adapter reported a failed turn). The wait DID resolve; the turn it resolved on produced nothing. Commonly a bad auth/model config. |

For a multi-id wait without `--any`, the exit code is the first non-zero
code among the ids (`0` only when all matched). With `--any` the group
exits `0` on the first real match; otherwise it reports a remembered
failure once every sibling has failed or the shared budget has run out.

#### `status` vs `wait`

`agentproto sessions` (or `--json`) is a **non-blocking snapshot** — it
shows current state. `wait` **blocks** until a state transition occurs.
Use `wait` in scripts and supervisors; use the snapshot for dashboards
and humans.

#### When to use `wait` vs `session_monitor` (MCP)

| Surface | Max timeout | Multi-session | Use when |
|---------|-------------|---------------|----------|
| `sessions wait` (CLI) | Unlimited (chains calls) | Yes (`--any` for first) | You have a shell and want to script a gate or supervisor loop. |
| `session_monitor` (MCP) | 49s (MCP constraint) | Yes (up to 20) | You're an agent with MCP tools and need to fan-in across children. |

Both hit the same daemon endpoint (`GET /sessions/:id/wait`); the CLI
chains across the ~55s per-call ceiling, while `session_monitor`
multiplexes across sessions but is capped by MCP's own timeout.

### `gc`

```bash
agentproto sessions gc                         # print plan, archive eligible
agentproto sessions gc --apply                 # actually archive
agentproto sessions gc --forget                # drop descriptors instead of archiving
agentproto sessions gc --older-than-days 7 --apply
```

Bulk garbage-collects terminal-status sessions (`exited`/`killed`/`error`).
By default it **archives** them (hidden from the default view, still
readable/importable) via `POST /sessions/gc`. Pass `--forget` to drop the
descriptors instead (the native conversation on disk survives). `--older-than-days`
keeps anything more recent. Live sessions are never touched.

```bash
agentproto sessions gc --retention --dry-run   # preview the on-disk retention pass
agentproto sessions gc --retention             # delete old terminal session dirs
```

`--retention` runs the **on-disk retention pass** instead: it **deletes**
terminal session dirs (`~/.agentproto/sessions/<id>/`, transcript included —
irreversible) past their age. Review lanes (`origin: "review"` / `review:`
label) go after `daemon.reviewSessionRetentionDays` (default `7`); every other
session only when `daemon.sessionRetentionDays` is set (default off; `0`
disables a rule). Live, pinned, `keepAlive` sessions and ancestors of a live
session are never deleted. `--dry-run` reports what would be deleted and
deletes nothing. The daemon also runs this pass itself 10 minutes after boot
and every 6 hours. Over MCP / HTTP the same pass is `session_gc` /
`POST /sessions/gc` with `retention: true`, plus optional `dryRun`,
`reviewMaxAgeDays` and `maxAgeDays` overrides.

```bash
agentproto sessions gc --adapter-caches --dry-run   # preview the cache sweep
agentproto sessions gc --adapter-caches             # reclaim disposable caches
```

`--adapter-caches` runs the **adapter-config cache sweep** instead: once every
session of a dead lineage is quiet for `daemon.adapterCacheRetentionDays`
(default `1`), the disposable paths a spawn recorded in its
`.agentproto-cache.json` (e.g. opencode's per-session `snapshot`,
`tool-output`, `log` under a redirected `XDG_DATA_HOME`) are deleted. The
resume store and non-disposable caches (pnpm store, uv-managed Pythons, …) are
kept. `--dry-run` reports what would be reclaimed and deletes nothing. Over
MCP / HTTP the same pass is `session_gc` with `adapterCaches: true` (plus
optional `dryRun` and `maxAgeDays`, the quiet-days override).

### `continue-interrupted`

```bash
agentproto sessions continue-interrupted
agentproto sessions continue-interrupted --send
agentproto sessions continue-interrupted --send --id ses_abc12 --id ses_def34
agentproto sessions continue-interrupted --send --prompt "continue from where you left off"
```

CLI parity for the `session_continue_interrupted` MCP verb. Lists the sessions
the **last daemon restart** cut off mid-turn — i.e., sessions that were still
in a running turn when the daemon process exited and whose turn therefore never
received a proper turn-end. Without `--send` it's a **dry run** that prints the
eligible sessions and exits without touching anything. Pass `--send` to send
each eligible session a one-shot continue prompt (resuming it in place first if
needed). Hits `POST /sessions/continue-interrupted`.

The opt-in `daemon.continueInterruptedOnBoot` config flag runs this pass
automatically whenever the daemon boots (with `--send` behaviour), so a crash
and restart can self-heal without manual intervention.

| Flag | Default | Description |
|------|---------|-------------|
| `--send` | `false` | Actually send the continue prompt to each eligible session. Without this the command is a dry run — it prints what it would do, then exits. |
| `--id <id-or-name>` | (all eligible) | Restrict to this session only. Repeatable. |
| `--prompt <text>` | *(default continue message)* | Custom text to send as the continue prompt. |
| `--json` | `false` | Emit `{dryRun, sessions, eligible, sent, skipped, failed}` instead of the human summary. Exits `1` if any session failed. |

### Sandbox sessions across a daemon restart

A session started with `--sandbox` (a provider box: e2b, Box, …) **survives a
host daemon restart**. On `daemon stop` / `daemon restart` / any graceful
shutdown the host *detaches*: it closes its connection to the box and leaves
the box and its agent session running. It does not kill the remote session and
does not stop or pause the box. The row is persisted as `running` with
`hostDetached: true` and a re-attach record (`sandboxReattach`: the box's
session id, the last box-transcript `seq` the host consumed, and when it
detached), so it is not read as dead. A crash leaves the same record (refreshed
with every snapshot), so a crash is recoverable too; the cursor may then be a
little stale, which can replay a few events twice.

At the next boot, **before** eager resume and `continue-interrupted`, the
daemon re-attaches every detached row:

1. reconnects to the saved `sandboxId` through the provider's `connect` (the
   `sandbox.reuse` path; it never boots a new box);
2. asks the box about its session: still running a turn, idle with events the
   host hasn't seen, idle, finished, or gone;
3. re-binds the **same session id** to the live box session. If the box kept
   working (or produced events meanwhile) those events are replayed from the
   saved `seq` into the host transcript, busy/turn state follows the box, and
   parent/inbox notifications fire as usual. The box's agent is **never
   re-prompted**, and `continue-interrupted` is not involved.

| Outcome at boot | Row |
|---|---|
| Re-attached | same id, `running`, `session:resumed` (`resumedFrom: "daemon-restart"`) |
| Box (or its session) no longer exists | `killed`, `endedReason: "sandbox_gone"`, ledger entry `gone` |
| Box session had finished while the daemon was down | `error`, `endedReason: "crashed"` |
| Box unreachable / provider not resolvable (transient) | plain `killed` / `daemon-restart` ghost, so eager resume still applies |
| Row exceeds its per-row deadline | if the provider's liveness probe (5 s cap) says the box is gone: `killed`, `sandbox_gone`, ledger `gone`; otherwise counted `failed` (detail `reattach timed out after Ns`) with the `killed` / `daemon-restart` ghost |

Each row's whole re-attach (connect, MCP handshake, session probe) runs under a
**30 s deadline** (override with `AGENTPROTO_REATTACH_TIMEOUT_MS` on the
daemon), so one wedged box can't hold the pass open: `pending` always drains to
0. A timed-out row is only detached on the host side; its box is never
stopped, paused or killed.

Counts are on `GET /health` and `daemon_health` as
`sandboxSessions: { attached, reattach: { detachedAtBoot, reattached, gone, failed, unserved, pending } }`,
and `agentproto daemon restart` prints them (see
[`daemon`](./daemon.md#start--restart--stop)).

**Box lifetime while detached.** Detach asks the provider to extend the box's
timeout to **60 minutes from the moment of detach** (`BootedSandbox.extendTimeout`,
e2b: `sandbox.setTimeout`), waiting at most 5 s so a slow provider API never
holds the shutdown. Providers cap this themselves (e2b hobby: 1 h); a provider
without the capability, or a rejected/timed-out request, leaves the box with
whatever lifetime it already had. So the upper bound on how long a restart can
take and still re-attach is the provider's remaining/extended box lifetime
(at most 60 min requested). A successful re-attach re-arms the box timeout
through `connect` again. Past the bound the provider reaps the box and the next
boot ends the row with `sandbox_gone`.

**Still tears the box down:** explicit `agent_kill` / `sessions stop`, idle
reap, and cost-budget kill. Out of scope (old behaviour kept): device-paired
sandboxes and local non-sandbox sessions end as `killed` / `daemon-restart`.
A re-attached session's `cancel()` is a no-op until its next prompt (the last
prompt isn't persisted), and killing a still-pending detached row before the
reattach pass has run cannot reach its box.

### `queue <id-or-name>`

```bash
agentproto sessions queue ses_abc12
agentproto sessions queue claude-tui --json
agentproto sessions queue claude-tui --deliver 2
agentproto sessions queue claude-tui --drop 3
agentproto sessions queue claude-tui --force 2
```

Inspects — and optionally manipulates — the session's prompt FIFO. With no
action flag, lists what's queued: each item's position (`1` = next to
dispatch), origin (`user`/`agent`/`child`), preview, and `queuedAt`.

| Flag | Effect |
|------|--------|
| `--force <n>` | Jump position `n` to the **front** of the queue without touching the in-flight turn. |
| `--deliver <n>` | Interrupt whatever is running and dispatch position `n` now. |
| `--drop <n>` | Remove the item at position `n` without delivering it. |

Positions are 1-indexed, matching `sessions prompt` output. After any
action the queue is re-listed to show the result.

### `inbox <id-or-name>`

```bash
agentproto sessions inbox ses_abc12
agentproto sessions inbox ses_abc12 --ack msg_3f2a91c0,msg_77e00000
agentproto sessions inbox ses_abc12 --ack all --json
```

Lists the session's **inbox** — typed messages from other sessions (or
from you, see `message` below) that it hasn't consumed yet: sender
(relation + session), kind, urgency, how it was delivered, and a text
preview. A message leaves the inbox when it's delivered into a turn, when
the session receives it through `inbox_wait`, or when it's acked. `--ack`
removes messages by id (or `all`); an acked message that's still waiting
in the prompt queue is dropped from the queue too. The full history stays
in the transcript either way. See [Messages between sessions](#messages-between-sessions).

### `message <id-or-name> "<text>"`

```bash
agentproto sessions message ses_abc12 "status?" --kind question
agentproto sessions message ses_abc12 "FYI: main was force-pushed" --urgency fyi
agentproto sessions message ses_abc12 "stop, the spec changed" --urgency interrupt
```

Sends a typed message to the session. It's recorded as a
`session-message` (never a `user-prompt`), rendered to the agent inside a
daemon-attested `<agentproto-message>` tag, and routed by `--urgency` like
any other message (see the tier table below). The daemon decides who it is
from, here and for `sessions prompt`:

- from your own terminal (the call carries an operator proof): `human`; from
  a paired device, `human` with `via="paired"`;
- from inside a session that holds a session token: that session, under
  the same rules as `message_send`;
- anything else: `unknown`. It is never shown as the human.

A sender that is not a session keeps `interrupt`. `--kind` is one of
`report` (default), `question`, `blocker`, `done`, `notice`.

### `checkpoint <id-or-name>`

```bash
agentproto sessions checkpoint ses_abc12
agentproto sessions checkpoint ses_abc12 --note "decision: keep the zod schema, drop yup"
agentproto sessions checkpoint ses_abc12 --json
```

Writes a structured **context-continuity checkpoint** for an agent-cli session
and prints the path of the JSON file:

```text
agentproto sessions checkpoint: ckpt_ses_abc12_1788371280000
  /Users/you/.agentproto/sessions/ses_abc12/checkpoints/ckpt_ses_abc12_1788371280000.json
```

The session keeps running and its transcript is untouched; the checkpoint is a
bounded summary saved next to its `events.jsonl`. `--note` records operator
notes (decisions, constraints) in the checkpoint. `--json` prints the daemon's
full response, `{ checkpointId, path, checkpoint }`. The field-by-field layout
is in the [handoff guide](../guides/handoff.md#reading-the-checkpoint).

HTTP twin: `POST /sessions/:id/checkpoint` with body `{ notes? }` (bearer
token required, like every mutating `/sessions` route). `404` for an unknown
session, `400` when it isn't an agent-cli session.

### `handoff <id-or-name> --to <harness>`

```bash
agentproto sessions handoff ses_abc12 --to codex --dry-run
agentproto sessions handoff ses_abc12 --to codex
agentproto sessions handoff ses_abc12 --to opencode --model anthropic/claude-sonnet-5 \
  --profile work-anthropic --note "tests in packages/api are the bar"
```

Hands a session's work to **another harness**: writes a checkpoint (as above),
then starts a NEW session on `--to` whose first prompt is that checkpoint. The
source session is **stopped** once the new one runs (crons re-pointed and
orchestrator scopes transferred) unless `--keep-source` is passed; either way
it is linked with `continuedTo`, and the new session carries `continuedFrom`,
the `checkpointId`, and `handoff: { fromHarness, toHarness, at }`.

| Flag | Meaning |
|------|---------|
| `--to <harness>` | Target harness slug (`codex`, `opencode`, `claude-code`, …). Required. |
| `--model <id>` | Model for the new session. Default: carried from the source. |
| `--profile <ref>` | Auth profile (billing wallet) for the new session. Rejected `400` if it isn't eligible for the resolved harness × route. |
| `--note "<text>"` | Operator notes carried in the checkpoint and the resume prompt. |
| `--keep-source` | Leave the source session running (default: stop it once the new one runs). |
| `--dry-run` | Print the checkpoint prompt that **would** be handed over. Nothing is written, nothing is spawned, the source session is not modified. |
| `--json` | Print the daemon's full response. |

Normal output: the new session id, its harness, and the checkpoint path.

```text
agentproto sessions handoff: ses_abc12 (claude-code) → ses_def34 (codex)
  checkpoint: /Users/you/.agentproto/sessions/ses_abc12/checkpoints/ckpt_ses_abc12_1788371280000.json
```

Handoff is something you trigger — it is **not** automatic by default (see
[contextSettings mode](../guides/handoff.md#when-does-a-handoff-happen)).
Step-by-step walkthrough: [Hand off from Claude Code to Codex](../guides/handoff.md).

HTTP twin: `POST /sessions/:id/handoff` with body
`{ to, model?, access?: { profileRef }, notes?, dryRun? }` → `201`
`{ continuedFrom, continuedTo, checkpointId, path, handoff, session }`, or
`200 { dryRun: true, checkpoint, prompt }` for a dry run. `400 to_required`
when `to` is missing, `404` for an unknown session or unresolvable harness.

### `migrate <id-or-name>`

```bash
agentproto sessions migrate ses_abc12
agentproto sessions migrate ses_abc12 --sandbox e2b --model anthropic/claude-sonnet-5
```

Resumes a **sandbox** session on a NEW box, for when the old one is dying,
dead, or just the wrong place. Needs a workspace with a git remote and a
checkpoint (the daemon's `sandbox.checkpoint` config, on by default for sandbox
sessions). In order:

1. If the old box is still running, take a final checkpoint of it (commits
   pushed, uncommitted files snapshotted to `agentproto-checkpoint/<branch>`).
   If it is gone, use the last recorded checkpoint.
2. Boot a new box from the same workspace remote and check out the same
   `wt/…` work branch. Commits stay commits; the snapshot's uncommitted part
   is restored as uncommitted changes.
3. Start the new session on the same harness, model and profile, with the
   transcript carried over as a context checkpoint.
4. Only then stop the old box. If any earlier step fails, the old session is
   left untouched.

| Flag | Meaning |
|------|---------|
| `--sandbox <provider>` | Provider for the new box. Default: the old session's. |
| `--model <id>` | Model for the new session. Default: carried over. |
| `--profile <ref>` | Auth profile (billing wallet) for the new session. |
| `--discard-uncommitted` | Migrate even if uncommitted files were not delivered, restoring only pushed commits. |
| `--json` | Print the daemon's full response. |

Refused with a clear error when the session isn't a sandbox session, when the
workspace has no git remote, when no checkpoint exists, or when the last state
never reached the remote (`checkpoint_not_delivered`). When the checkpoint
reports uncommitted files that never reached the remote, it refuses with
`uncommitted_not_delivered`, names the files, and leaves the old box running;
the error also reports where a private host copy was saved (or that none was).

HTTP twin: `POST /sessions/:id/migrate` with body
`{ sandbox?, model?, profile?, notes?, discardUncommitted? }` → `201 { migratedFrom, migratedTo,
sandboxId, branch, restore, oldSessionKilled, session }`. MCP: `session_migrate`.

### `report`

```bash
agentproto sessions report                 # last 12h, default top-N
agentproto sessions report --since 24h
agentproto sessions report --since 7d --topN 10
agentproto sessions report --json
```

Fleet-wide stats over a **start-time window**, merged from the live registry
and cold on-disk rows so a busy host's `HISTORY_CAP` doesn't undercount the
window. Same payload as the `sessions_report` MCP tool / `GET /sessions/report`.

| Flag | Default | Description |
|------|---------|-------------|
| `--since <t>` | `12h` | Window start, relative (`12h`, `7d`) or ISO. |
| `--topN <n>` | daemon default | How many costliest / longest sessions to list (positive integer). |
| `--json` | off | Emit the full report object. |

Reports session counts by harness and model, status + end-reason breakdown,
total/average wall-clock duration, tokens and estimated cost (split
subscription vs api-key billing when the session's resolved auth mode says
so), PRs opened by in-window sessions, the top-N costliest and top-N
longest-running sessions, every currently-active session, and every alive
`keepAlive` "permanent" agent. Requires a running daemon; a 404 means the
daemon predates this route — restart it.

## Messages between sessions

Sessions in the same tree talk through **typed messages**, separate from
prompts. A prompt is an instruction from whoever drives a session; a
message is a report between sessions whose sender the daemon **attests**:
the `from` block (session id, relation, label, and the sender's agent slug when one is bound) is computed from the
caller's verified identity and the session tree, and no send request can
set it. The recipient's agent sees each message as its own
`<agentproto-message id=… from="child" session=… kind=…><body>…</body></agentproto-message>`
block. It's never glued onto another prompt, and its body is escaped so
it can't forge a header. The recipient's transcript records a
`session-message` record, never a `user-prompt`.

Who may message whom: child → parent, parent → direct child, human/daemon
→ anyone. Siblings only with `defaults.messaging.allowSiblings: true`. Any
session of the **same workspace** may also message any other session of that
workspace, even without a tree edge (relation `granted`) - that allowance is on
by default and is turned off with `defaults.messaging.allowSameWorkspace:
false`.

Workspaces that belong together can be linked with
`defaults.messaging.peerGroups`, a list of groups of workspace slugs, e.g.
`[["demo-app", "app-orchestrator"]]`: two sessions may message
each other without a tree edge when both workspace slugs sit in the **same**
group. The group allowance is independent of `allowSameWorkspace` (a group
link holds even when the same-workspace rule is off) and it is narrow: a
session without a workspace slug is never linked, and a pair whose slugs only
appear in different groups keeps today's refusal. The default is no group at
all, so a deployment that never configures one behaves exactly as before.

Precedence: a tree edge decides first. A parent and a direct child always
pass; a sibling passes only with `allowSiblings` - **except** that a sibling
pair whose workspaces are linked by a peer group is allowed even without
`allowSiblings` (the operator explicitly grouped those workspaces, and agents
spawned under one orchestrator are always siblings); the message then carries
relation `granted`. Two siblings of the SAME workspace are still gated by
`allowSiblings`. With no tree edge, same-workspace needs `allowSameWorkspace`
and a peer-group link always passes.

### Explicit session grants

An operator can also write a relation down directly, as an AIP-38 grant
under `defaults.messaging.grants`. This key keeps its name: it is the one
list of session-to-session grants, and it now covers messaging and the
drive gate together. A matching `allow` admits a send or a drive call the
legacy rules refuse; a matching `deny` wins. This is the migration input for
turning a switch off for everyone and granting only the pairs that need it
(for example `defaults.messaging.allowSameWorkspace: false` plus a grant for
the brain).

The accepted shape is a strict subset of an AIP-38 `Grant`: a non-empty
string `principal`, at least one action from the table below (with an
optional `scope`), and optional `effect`, `ttl_seconds`, `granted_at` and
`revoked`. An object-form principal and `conditions` are rejected.

Which action guards which tool:

| Action | Tools it may admit |
|---|---|
| `session:message` | `message_send`, `message_reply`, `POST /sessions/:id/messages`, the box parent relay (unchanged) |
| `session:prompt` | `agent_prompt` |
| `session:control` | `agent_interrupt`, `agent_kill`, `session_restart`, `session_continue_fresh` |

`agent_prompt`, `agent_interrupt` and `agent_kill` also take `sessionId` (or
`id`) as `"label:<operatorLabel>"`: it resolves to the one LIVE session whose
immutable `operatorLabel` equals the label (the resolver `message_send` uses; a
killed or retired twin never matches). No live match is
`no_live_session_for_label`, several is `ambiguous_label` (the error lists only
the ids the caller may drive, and picks none). The check below then runs on the
resolved session, so a label never bypasses the owner gate or a grant.

For the drive tools the legacy rules stay in `session-owner.ts` and are
checked FIRST, byte for byte as before: the human operator, the session
itself, the session that spawned it, an ancestor in the spawn tree, and an
`allowPromptFrom` entry all still pass without any grant. A grant is
consulted only when that gate refuses, and only for a session caller. It
admits any OTHER caller, then reports rule `policy.matched-grant`.

Scope forms, all matched against the target (the message recipient, or the
session being driven):

- `<sessionId>` - one exact session.
- `label:<operatorLabel>` - the target's operator label.
- `workspace:<slug>` - the target's **verified** workspace (its cwd
  resolves to a registered workspace); an unresolvable cwd fails closed.

Sender principals:

- `session-label://<label>` - a session carrying that operator label.
- `*` - any sender.

Worked example: the Orchestrator brain may message the `demo-app`
workspace, may prompt its sessions, and may control them (interrupt, kill,
restart, continue fresh); any session of the daemon may reply to the brain:

```json
{
  "defaults": {
    "messaging": {
      "allowSameWorkspace": false,
      "grants": [
        {
          "principal": "session-label://orchestrator-brain-persistent",
          "effect": "allow",
          "actions": [
            { "action": "session:message", "scope": "workspace:demo-app" },
            { "action": "session:prompt", "scope": "workspace:demo-app" },
            { "action": "session:control", "scope": "workspace:demo-app" }
          ]
        },
        {
          "principal": "*",
          "effect": "allow",
          "actions": [{ "action": "session:message", "scope": "label:orchestrator-brain-persistent" }]
        }
      ]
    }
  }
}
```

#### Reporting to an orchestrator from a scheduled job

For alerts alone, append only the second grant above to
`defaults.messaging.grants`. It lets **any session** send a message to
the named recipient, including a cron run whose sibling would otherwise be
unreachable. Reserve a unique operator label for that recipient. If only
one operator-started root monitor should send alerts, replace `"*"` with
its principal, for example `"session-label://health-monitor"`. A child
label cannot serve as a sender credential.

Have the monitor or a parentless worker call
`message_send({to: "label:orchestrator-brain-persistent", text: "health check failed"})`.
Check that the result has `ok: true` and the expected live session in `to`.
A missing or ambiguous label needs operator attention. Keep `message_parent`
for reports along the recorded parent link.

For a manager that needs to accept prompts from that orchestrator across
restarts, set `allowPromptFrom: ["label:orchestrator-brain-persistent"]`
when starting the manager. The message grant alone gives no drive rights.

How a grant is read: `GET /permissions/grants` returns the explicit grants
as written under `configured`, beside the switch-derived `grants`;
`permissions_explain` for `session.message` or `session.drive` answers the
deciding rule (`policy.matched-grant` for an admitted call) through the same
`decide()` the send and drive paths enforce. For `session.drive` it accepts
an optional `tool` (default `agent_prompt`) and reports the decision
`authoritative: true`.

A matching deny removes only grant-derived reasons: it never overrides a
tree edge, the operator or the system. For the drive gate a matching deny
prevents only the NEW admission; it does not remove an `allowPromptFrom`
grantee or a parent (a follow-up). The switches (`allowSiblings`,
`allowSameWorkspace`, `peerGroups`) keep working exactly as before and stay
the migration input for one release. `message_parent` and the box parent
relay are tree-only: a grant can neither create nor remove those relations.

Known limits, deliberately left for later PRs:

- `defaults.tasks.operatorDelegates` is NOT a drive action. It gives the
  task ledger its operator rights, which AIP-39 does not declare, and
  `effective-grants.ts` lists it as `unmapped` for that reason.
- The HTTP drive routes (`POST /sessions/:id/prompt`, `/interrupt`, `/kill`,
  ...) apply no owner gate today and still do not. An anonymous loopback
  caller is the operator; a claimed session reaching them is not evaluated.
  This gap is to be taken after the spawn-proof counters are read.
- `effective-grants.ts` and its derived list are untouched.

### Tools (MCP)

| Tool | Inputs | Use |
|---|---|---|
| `message_parent` | `{message, kind?, urgency?, interrupt?, replyTo?}` | Report up to the session that spawned you. |
| `message_send` | `{to: "parent" \| sessionId \| "label:<label>", text, kind?, urgency?, replyTo?, correlationId?, data?, declaredSender?}` | Message a tree neighbour. `to: "label:<label>"` resolves to the one LIVE session whose immutable `operatorLabel` equals `<label>` (the notion `allowPromptFrom: "label:..."` uses; the mutable `label` never matches), so a sender survives a restart that changes the session id. No live match is `no_live_session_for_label`, several is `ambiguous_label` (ids you may message are listed, none is picked). The permission check runs on the resolved session, so a label never widens who can be reached. `declaredSender: "cc:<session_id>"` is accepted only from the shared unverified `claude-desktop` identity and refused (`declared_sender_refused`) for any call that carries a session identity; the recipient sees `[declared sender: cc:<id>, unverified]`, a `reply to:` line and `declared-sender` on the tag. Declared, not proven: urgency stays capped (never `interrupt`) and permissions use the real caller. |
| `message_reply` | `{replyTo, text, kind?, urgency?}` | Answer a message you received — routed to its sender, same thread. |
| `inbox_list` | `{from?, kind?, correlationId?, limit?}` | Read your un-consumed messages. |
| `inbox_ack` | `{ids \| "all"}` | Acknowledge (remove) them. |
| `inbox_wait` | `{from?: ids \| "children", kind?, correlationId?, timeoutMs? (1–49 s), ack?}` | Block until a matching message arrives; returns `{messages, timedOut, pendingChildren}`. |

HTTP: `POST /sessions/:id/messages` (human sender, or a session via the
trusted `?callerSessionId=`), `GET /sessions/:id/inbox`,
`POST /sessions/:id/inbox/ack`. Bus/SSE: `session:message` (at send and
again at delivery).

### Delivery tiers

| urgency | recipient in `inbox_wait` | idle | busy (its prompted turn) | busy (autonomous turn) |
|---|---|---|---|---|
| `fyi` | returned by the wait | inbox only — no wake; a one-line digest opens its next turn | inbox only | inbox only |
| `next-turn` | returned by the wait | its own turn now | queued; delivered when the turn ends | queued |
| `steer` | returned by the wait | its own turn now | **injected into the running turn** if the agent supports ACP steering (`steering: true` in `session_list`), at most once per 10 s — else next-turn. A session's message never steers into a turn a human opened: it stays queued for the next turn; a human follow-up still steers in | next-turn (never steered) |
| `interrupt` | returned by the wait | its own turn now | cancels the turn and delivers — only when granted (humans always; sessions only with `defaults.messaging.agentInterrupt: "allow"`), otherwise delivered as `steer` | same |

Default urgency by kind: `blocker`/`question` → `steer`, the rest →
`next-turn`. Every send result reports the tier actually used
(`urgencyApplied`), so a sender is never told a message interrupted when
it didn't.

### Supervising without ending your turn

A supervisor that fans out children should **not** end its turn to wait
for them — nothing wakes an idle parent on a timer. Loop on `inbox_wait`
instead; it returns as soon as a child reports, and `pendingChildren`
tells you when to stop:

```text
agent_start {…child A…}   agent_start {…child B…}
loop:
  inbox_wait { from: "children", kind: ["done", "blocker"], timeoutMs: 45000 }
  → handle each returned message (message_reply to answer a blocker)
  until both are done, or pendingChildren is empty
```

Children report with `message_parent` (or `message_send {to: "parent"}`)
using `kind: "done"` when finished and `kind: "blocker"` when stuck.

## Interrupting a live session

Use `agentproto sessions prompt <id> --prompt "..." --interrupt`, or call
the same capability through the MCP `agent_prompt` tool and the HTTP prompt
route:

```text
CLI:  agentproto sessions prompt <id-or-name> --prompt "..." --interrupt
MCP:  agent_prompt { sessionId, prompt, interrupt: true }
MCP:  agent_prompt { sessionId: "label:<operatorLabel>", prompt }   # by label
HTTP: POST /sessions/:id/prompt?wait=false  { "prompt": "...", "interrupt": true }
```

By default, sending a prompt to a session that's still mid-turn
**queues it** (FIFO) — the prompt is dispatched automatically when the
current turn ends, so fan-in bursts are delivered in order instead of
dropped. Passing `interrupt: true` changes that: the daemon cancels
the in-flight turn (the adapter's own soft Ctrl-C — ACP
`session/cancel`, or an adapter-specific SIGINT), waits for it to
actually settle, then delivers the new prompt on the **same** live
session — same process, same conversation history, no re-spawn.
`interrupt` is a no-op when the session is already idle.

A target whose adapter advertises mid-turn steering (`capabilities.steering`,
e.g. claude-code over ACP) does not wait for turn end: a prompt sent without
`interrupt` is **steered** into the running turn at its next safe point (FIFO,
turn undisturbed) — except a session's prompt into a turn a human opened,
which stays queued and runs in its own turn afterwards; a human follow-up
still steers in. `agent_prompt` / the prompt route say exactly what happened:

| `delivery` | `pending` | Meaning |
|------------|-----------|---------|
| `delivered` | `false` | Target was idle (or `interrupt` cut the turn) — the prompt is running now. |
| `steered` | `false` | Injected into the running turn. `deliveredAt` is set. |
| `queued-mid-turn` | `true` | **Not delivered yet** — parked until the turn ends. `queueId` identifies it. |

Pass `steer: false` to force plain queueing. A prompt that stays queued shows
up as `pendingPrompts` (with `ageMs`, `stale` past
`defaults.messaging.pendingPromptStaleMinutes`, default 5) in `session_list`
and `session_recap`, and its sender gets a `notice` message once it goes
stale. `deliverWithin: <seconds>` (with `deliverWithinVia: auto | steer |
interrupt`, default `auto` = steer, else interrupt) makes the daemon force
delivery if the prompt is still queued after that long. A session's `auto` or
`steer` deadline does not force a turn a human opened: the prompt stays queued
until that turn ends; an explicit `interrupt` deadline still cancels it.

This is deliberately narrower than `restart` or `stop`:

| Action | Effect |
|--------|--------|
| `interrupt: true` on `agent_prompt` / prompt route | Cancels the current turn only; session and context survive; next prompt continues the same conversation. |
| [`stop`](#stop-id-or-name) | Kills the process outright (SIGTERM). Conversation ends unless you `restart`. |
| [`restart`](#restart-id-or-name) | Re-spawns from history, attempting to resume via the adapter's own session id — a new process, not a redirect of a live one. |

A few edge cases worth knowing:

- If the adapter's session handle doesn't support cancellation, the
  call fails with a clear error rather than silently dropping the new
  prompt.
- The daemon waits up to 30s for the cancelled turn to settle
  (`busy` flipping back to `false`) before giving up — a safety net
  for an adapter that never delivers a turn-end for the turn it just
  cancelled, not the normal path.
- On the HTTP route, `interrupt` only takes effect with
  `?wait=false` (the fire-and-forget arm, same one MCP `agent_prompt`
  always uses) — the default blocking `wait=true` call has no
  interrupt semantics of its own since it just waits on `sendPrompt`.

## Raw events (HTTP)

```text
GET /sessions/:id/events?since=<seq>&limit=<n>
```

No CLI subverb wraps this — it's an HTTP-only route for a frontend
that wants the raw, per-kind records (tool calls, plans, usage
updates, …) instead of the collapsed markdown/JSON `/export` gives.
It reads the same `events.jsonl` agentproto's daemon-events export
strategy reads (see
[concepts/session-transcripts.md](../concepts/session-transcripts.md)).

| Query param | Default | Notes |
|-------------|---------|-------|
| `since` | `0` | Only return records with `seq` greater than this cursor. Must be a non-negative integer or the route 400s (`invalid_since`). |
| `limit` | `500` | Max records per call, clamped to `[1, 2000]`. |
| `tail` | unset | Return the LAST N records (oldest first, N clamped to `2000`), read from the end of the file; `since` and `limit` are ignored. The response adds `hasMore` (older records exist) and `complete` is `true`. Must be a positive integer or the route 400s (`invalid_tail`). Carry on with `since=nextSeq` or `/events/stream`. |

Response: `{sessionId, events, nextSeq, complete}` — `events` is the
raw parsed JSONL objects (`seq > since`, capped at `limit`); `nextSeq`
is the last returned event's `seq` (or `since` unchanged if nothing
matched); `complete` is `false` when more events exist beyond
`limit` — poll again with `since=nextSeq` to keep draining. `404`
(`no_transcript`) when the session never wrote an `events.jsonl` (a
PTY/command session, or an agent-cli session that predates this
feature).

## Examples

```bash
# Start a persistent Claude Code session and attach
agentproto sessions start claude-code --workspace my-app --attach

# Start a scoped orchestrator that can spawn + supervise sub-agents
agentproto sessions start claude-code --orchestrator --attach

# Spawn a PTY-backed REPL with a friendly name
agentproto sessions terminal --slug claude-tui --attach -- claude

# List, peek, detach
agentproto sessions
agentproto sessions --attach claude-tui    # then Ctrl-] q

# Watch the dashboard, drive interactively
agentproto sessions --watch

# Stop everything you can find
agentproto sessions --json | jq -r '.[].id' | xargs -n1 agentproto sessions stop

# Export a transcript once the session is done
agentproto sessions export ses_abc12 -o transcript.md
```

## See also

- [Session transcripts](../concepts/session-transcripts.md) — what's
  captured in `events.jsonl`, event kinds, native vs daemon export
  sources, the PTY exception
- [Hand off from Claude Code to Codex](../guides/handoff.md) — `checkpoint` /
  `handoff` end to end, the checkpoint file, `--dry-run`
- [`chat.md`](./chat.md) — sending follow-up prompts to a live
  session, incl. what happens when the target is dead or mid-turn
- [Roles](../concepts/roles.md) — the spawn-time delegation gate
  behind `agent_start`'s `role` field, the privilege lattice, and the
  `role_list` introspection tool

## Push frames on `GET /events`

Besides `boot`, `heartbeat-*`, `conv-turn-appended`, `remote-log` and
`config:changed`, the `/events` SSE stream carries session, approval and
permission frames, so a client can react instead of re-reading `GET /sessions`. Each is
a JSON object with an `at` timestamp and only the ids and the changed state;
read the row with `GET /sessions/:id` for the rest.

Narrow the stream server-side with `?types=`, a comma-separated list such as
`GET /events?types=session.,approval.`. An entry ending in `.` or `:` matches
every type with that prefix; any other entry matches that exact type. Without
the parameter every frame is delivered. An unknown entry matches nothing and
is not an error. Older daemons ignore the parameter and send every frame, so
clients should keep filtering on their side too.

Every stored frame carries an SSE `id: <epoch>-<seq>` line, where `epoch` is
the daemon ring creation time in ms and `seq` increments by one per stored
frame. The JSON payload is unchanged, and `remote-log` diagnostic frames are
never stored and carry no `id`. The daemon keeps the last 1000 frames or 2 MB
of serialized frames, whichever comes first. Reconnect with `Last-Event-ID`
(the standard SSE header) or `?lastEventId=` (for clients that cannot set
headers); the daemon replays the frames after that id (with `?types=` applied)
and then goes live, with no drop or duplicate across the switch. If the id is
from another epoch, unparsable, or evicted, the stream sends one
`{ type: "gap", at, reason: "restart" | "evicted" }` frame first, then goes
live. Without an id there is no replay and no gap, as before.

| `type` | Fields | When |
|---|---|---|
| `gap` | `at`, `reason` | resume cursor could not be replayed (`restart`: other epoch/unparsable; `evicted`: older than the ring) |
| `session.created` | `sessionId`, `parentSessionId?`, `label?` | a session is spawned |
| `session.state` | `sessionId`, `busy`, `awaitingInput?` | `busy: true` when a prompt starts a turn, `busy: false` (with `awaitingInput`) when it ends; a queued prompt emits nothing |
| `session.ended` | `sessionId`, `status`, `exitCode?`, `reason?` | the session exits, is killed or errors |
| `session.updated` | `sessionId`, `patch` | a list row changes: rename (`title`, `label`, `slug` with `null` = cleared, plus `renamedByUser?`), pin (`pinned`; a newly pinned session is appended at the end of the pinned group), awaiting input (`awaitingInput`, true on `session:awaiting-input`, the override's value on `session_flag_status`, false on `session:awaiting-question-answered` or `session:permission-resolved`), or resume (empty `patch`, read that one row) |
| `session.reordered` | `ids` | the pinned group is reordered; `ids` is the requested order — pinned sessions not listed keep their relative order after the listed ones; re-read `GET /sessions` for the full pinned order |
| `approval.requested` | `approvalId`, `kind`, `taskId?` | an approval becomes pending |
| `approval.resolved` | `approvalId`, `outcome`, `taskId?` | `outcome` is `approved`, `denied`, `expired` or `cancelled` |
| `permission.requested` | `permissionId`, `sessionId`, `toolName?` | a permission request (tool permission or a multi-field question) is parked in the inbox; carries no request text or tool input, read `GET /permissions?sessionId=` for the pending rows |
| `permission.resolved` | `permissionId`, `sessionId`, `decision` | `decision` is `approve`, `deny` or `cancelled` (including session-teardown cancellation) |

A client applies a `session.updated` `patch` to its held row. On an empty
patch or a key it does not know, it reads that one row with
`GET /sessions/:id?fields=<its fields>`. `session.updated` patches carry the
new `awaitingInput` value (true on `session:awaiting-input`/flag, false on a
question answer or a permission resolution); it also becomes false whenever a
`session.state` frame reports `busy: true` or `awaitingInput: false`.
