# `agentproto host`

Two read-only verbs: [`host load`](#agentproto-host-load), the human report on why a
machine is slow, and [`host health`](#agentproto-host-health), a verdict on whether
it can take more agents. A third, [`host stop-process`](#agentproto-host-stop-process),
stops one runaway process that belongs to a daemon session. A fourth,
[`host reap-orphans`](#agentproto-host-reap-orphans), stops operator-whitelisted
agentproto-owned orphans that no live session owns.

## `agentproto host load`

```text
agentproto host load [--full] [--json] [--watch <seconds>] [--budget <ms>]
                     [--fresh] [--local] [--no-color]
```

One-screen report on why a machine is slow. It replaces the hand-run
`top` / `vm_stat` / `iostat` / `ps` / `lsof` session with one command that
also names the agent session behind each heavy process. Read-only: it needs no
sudo and never kills anything.

## What it shows

| Section | Content |
|---------|---------|
| `load` | Load average 1/5/15 min against the core count (`= 55.3x per core`) |
| `cpu` | User / sys / idle percent over a 1 s interval |
| `memory` | Used, wired, compressor, cached, free and *available* (free + reclaimable) |
| `swap` | Used of total and percent |
| `disks` | Per disk: transfers/s, MB/s, KB per transfer |
| `WARNINGS` | See below |
| `TOP BY CPU` / `TOP BY MEMORY` | Ten heaviest processes, each with its owner |

`TOP BY MEMORY` ranks by memory **footprint**, not RSS: on macOS that is
resident plus compressed pages (`top`'s `MEM` + `CMPRS`), on Linux it is
`Pss + SwapPss`. A process the footprint probe did not cover falls back to RSS
and is marked `*`.

`--full` adds a per-session rollup (memory, CPU, process count per session) and
the complete process list.

### Owners

| Owner | Meaning |
|-------|---------|
| `sess_xxx (label)` | Descends from that session's adapter process |
| `daemon` | The agentproto daemon and its own children |
| `provisioning` | Worktree provisioning (`pnpm install`, builds) not yet attached to a session |
| `orphan` | Left behind by a session that is gone (`orphan (sess_xxx)`, from its adapter-config path, worktree or `AGENTPROTO_SESSION_ID`), or reparented to init (ppid 1) and either a build tool / dev server (vitest, tsc, vite, `pnpm install`, ...) or running in a deleted directory |
| `system` | OS services and installed apps (`/System`, `/Library`, `/Applications`, `*.app`), or another system user |
| `other` | Everything else: your shells, editors, services started by `launchd` or `systemd`, other users |

## Warnings

| Warning | Fires when |
|---------|-----------|
| `swap` | Swap used above 50% (`critical` from 85%) |
| `load` | 1-minute load above 4x the core count |
| `orphan` | An orphan older than 30 min that is using more than 5% CPU, or is a dev server (vite, next, webpack, ...) listening on a port |
| `deleted-cwd` | A process whose working directory was deleted (the classic `node -e mkdirSync(...)` loop) |
| `fs-scan` | `find` / `bfs` / `fd` / `du` / `tree` rooted at `/`, `~`, the home directory, `/Users`, `/home` or `/Volumes` |
| `duplicate-port` | Two or more unrelated processes listening on the same TCP port (workers forked by one parent do not count) |

Having pid 1 as parent is not enough to be an orphan: every service or app that
`launchd` starts (for example a `brew services` daemon) has it too, and is
`other` or `system`. The build-tool rule is a heuristic: a dev server you run as
a service still counts. The report only names the process; nothing is killed.

## Flags

| Flag | Default | Description |
|------|---------|-------------|
| `--full` | off | Per-session rollup and every process |
| `--json` | off | Machine-readable report, the same JSON as `GET /host/load` |
| `--watch <s>` | off | Refresh every `<s>` seconds; with `--json`, one JSON object per line |
| `--budget <ms>` | 1900 | Time budget for the sample, at least 300 |
| `--fresh` | off | Bypass the daemon's 2 s cache |
| `--local` | off | Sample in this process instead of asking the daemon (no session attribution) |
| `--no-color` | off | Plain output |

Exit codes: `0` ok, `1` the report could not be produced, `2` bad usage.

## Speed and partial results

The call is bounded (about 2 s by default, even at load 500). Every probe runs
in parallel under its own timeout; one that is missing, denied or too slow is
named on a `partial:` line and the rest of the report still ships. On a
saturated Mac the `top` call that measures per-process footprint can take
10 s or more, so it is usually reported `partial` at the default budget and the
memory ranking falls back to RSS. Pass `--budget 15000` when you want the
footprint on a busy host.

When the daemon is absent or does not answer in time (the situation this verb
exists for), the CLI samples in-process and says so under the header; only
session attribution is lost.

## Platforms

| | macOS | Linux |
|-|-------|-------|
| CPU, disks | `iostat -c 2 -w 1` | two `/proc/stat` and `/proc/diskstats` reads |
| Memory | `vm_stat` + `memory_pressure` | `/proc/meminfo` |
| Swap | `sysctl vm.swapusage` | `/proc/meminfo` |
| Process table | `ps` | `ps` |
| Footprint | `top -l 1 -o mem -stats pid,mem,cmprs` | `/proc/<pid>/smaps_rollup` |
| Listening ports | `lsof -iTCP -sTCP:LISTEN` | `ss -ltnp` |
| Working directory | `lsof -d cwd` plus an existence check | `readlink /proc/<pid>/cwd` |

Other platforms are not covered by dedicated probes: the report falls back to
Node's own load, memory and CPU-count figures and shows the rest as
`unavailable`.

## Other surfaces

- REST: `GET /host/load?detail=summary|full&fresh=true&budgetMs=<ms>` on the
  daemon.
- MCP: the `host_load` tool takes `detail` (`"summary"` or `"full"`), `fresh`
  and `budgetMs`, and returns the same JSON. A subtree-scoped caller sees the
  host metrics plus only its own sessions' processes and warnings
  (`scoped: true`).
- In-process: `getHostLoadService()` (and `createHostLoadService()`,
  `collectHostSample()`) are exported from `@agentproto/runtime`, so a
  scheduler such as the provisioning queue can gate heavy jobs on
  `report.loadPerCore`, `report.swap` or `report.warnings` without shelling
  out. One probe round is shared by all callers within the 2 s cache window.

## `agentproto host health`

```text
agentproto host health [--json] [--watch <seconds>] [--budget <ms>] [--local]
                       [--no-color] [--warn-load <x>] [--crit-load <x>] [...]
```

Answers "is this host OK to spawn more agents?" in a few lines, and is meant to
be called from cron or scripts. The first line is the verdict and the reasons;
a compact table of every check follows.

```text
WARN  load 2.6x per core on 12 cores; 11 orphan processes (ppid 1)

CHECK         STATUS  VALUE          WARN   CRIT
load          WARN    2.60x per core >=2x   >=4x
ram           OK      41.2% avail    <15%   -
swap          OK      12.0% used     >=50%  -
mem pressure  OK      ok             -      -
daemon        OK      up 3d          <60s   -
daemon mem    OK      1.2 GB         >=3 GB -
sessions      OK      9 live         >=30   >=60
busy          OK      3 busy         >=8    >=16
orphans       WARN    11             >=10   >=30
busy orphans  OK      0              >=1    >=5
disk          OK      212 GB free    <10 GB <2 GB
```

**Exit codes:** `0` OK, `1` WARN, `2` CRIT. A host that cannot be sampled at all
also exits `2` (fail safe). A usage error (bad flag or value) exits `64`, so it
cannot be mistaken for a verdict. With `--watch` the exit code is the last
verdict.

### Checks and default thresholds

A limit trips when the value is **at or above** it (load, swap, counts) or
**below** it (RAM available, uptime, disk free). The defaults live in one place,
`DEFAULT_HEALTH_THRESHOLDS` in `packages/cli/src/commands/host-health.ts`; the
load limit and the swap WARN limit are the daemon's own `host_load` limits. The
swap CRIT limit (95%) is deliberately **not**: it is decoupled from the runtime's
`swapCriticalPercent` (85), which keeps driving the `host_load` swap warning.

| Check | WARN | CRIT | Flags |
|-------|------|------|-------|
| `load`: 1-minute load / cores | `>= 2` | `>= 4` | `--warn-load` `--crit-load` |
| `ram`: available / total (free + reclaimable) | `< 15%` | never alone | `--warn-mem` |
| `swap`: used percent | `>= 50%` | never alone | `--warn-swap` |
| `mem pressure`: RAM exhausted (plus swap on Linux) | - | Linux: swap `>= 95%` and RAM available `<= 5%`; macOS: `memory_pressure` free `<= 5%` | `--crit-swap` `--crit-mem` |
| `daemon`: `GET /health` | uptime `< 60 s` (just restarted) | unreachable | `--warn-uptime` |
| `daemon mem`: memory held by the daemon process | `>= 3 GB` | never | `--warn-daemon-mem` (GB) |
| `sessions`: live agent sessions | `>= 30` | `>= 60` | `--warn-sessions` `--crit-sessions` |
| `busy`: live sessions mid-turn | `>= 8` | only with a real resource signal* | `--warn-busy` `--crit-busy` |
| `orphans`: processes whose [owner](#owners) is `orphan` | `>= 10` | `>= 30` | `--warn-orphans` `--crit-orphans` |
| `busy orphans`: the `orphan` warnings of `host_load` (old and busy) | `>= 1` | `>= 5` | `--warn-busy-orphans` `--crit-busy-orphans` |
| `disk`: free space where the sessions dir lives | `< 10 GB` | `< 2 GB` | `--warn-disk` `--crit-disk` (GB) |

**Swap and RAM are advisory.** Each caps at `WARN` on its own: macOS does not
release swap after a spike, so 91% swap with 59% of the RAM free is not an
emergency (and `host guard` would otherwise block every gate for hours). On
Linux, only swap and RAM being at their limit at the same moment makes
`mem pressure` (and the verdict) `CRIT`. On macOS swap is reported only and the
free-memory percentage reported by `memory_pressure` alone makes `mem pressure`
`CRIT` (together with load as a separate check). `host health` probes
`memory_pressure` on macOS and grades the same measure as the command guard, so
the two agree; it falls back to the `vm_stat` available split when the probe
fails. `--crit-swap` and `--crit-mem` set those limits.

\* **Busy sessions are advisory on their own.** A high busy-session count usually
means sessions are waiting on a remote model, not that the host is under local
pressure. `busy` caps at `WARN` by itself and reaches `CRIT` only together with a
real resource signal: `load` at its critical limit, or the combined
`mem pressure` check at CRIT.

Overrides must stay ordered (`--warn-load` at most `--crit-load`, `--warn-mem`
at least `--crit-mem`, and so on). A check with no data (no swap probe, or
`--local` for the daemon and session checks) shows `SKIP` and never changes the
verdict.

Thresholds can also be set in `~/.agentproto/config.json` under `hostGuard.health`
(same keys as the threshold names, e.g. `warnBusySessions`, `critLoadPerCore`).
Precedence is: command flag > config > default. Invalid config values are reported
and ignored (never silently applied); no `hostGuard.health` block keeps the
defaults (apart from the busy-cap rule above).

If the daemon is unreachable the verdict is `CRIT`, but the other checks are
still reported from an in-process sample (the same fallback `host load` uses),
with a note under the verdict.

### Flags

| Flag | Default | Description |
|------|---------|-------------|
| `--json` | off | `{verdict, exitCode, sampledAt, reasons[], checks[], thresholds}`; each check has `id`, `label`, `status`, `value`, `unit`, `display`, `threshold` and `detail` |
| `--watch <s>` | off | Re-check every `<s>` seconds; with `--json`, one JSON object per line |
| `--budget <ms>` | 1900 | Time budget for the sample, at least 300 |
| `--local` | off | Skip the daemon: no daemon check, no session counts |
| `--no-color` | off | Plain output |

Read-only: it needs no sudo and never kills or changes anything. The session
counts come from `GET /sessions`, the daemon check from `GET /health`, and the
rest from the `host_load` report.

## `agentproto host stop-process`

```text
agentproto host stop-process <pid> --reason <text> [--grace <ms>] [--json]
```

Stops ONE process that saturates the host (a whole-disk scan, a runaway build),
through a narrow right the daemon checks (`POST /host/processes/:pid/stop`). It
stops a process only when it descends from a live daemon session. The daemon
refuses itself and its ancestors, a session's own adapter process (stop the
session instead), another user's process, and anything outside every session.

It sends SIGTERM, then SIGKILL after `--grace` only if the pid still runs the
same command. Every attempt is logged with the caller and the reason in
`~/.agentproto/host-stop-process.log`, and the owning session gets a system
notice.

| Flag | Default | Description |
|------|---------|-------------|
| `--reason <text>` | required | Why, at most 500 characters |
| `--grace <ms>` | 5000 | Delay before SIGKILL, 0 to 60000 |
| `--json` | off | Print the daemon's answer as JSON |

Exit codes: `0` stopped, `3` refused, `2` daemon unavailable, `64` bad usage.

`host guard` escalates a whole-disk scan at once, whatever the host level, once
per pid, naming the owning session and this command. The built-in
`defaults.permissionGrants` entry lets the `host-guard-escalation` session run
`Bash(agentproto host stop-process:*)` without a prompt and nothing else (`{}`
removes every grant).

It also checks free space on the volumes holding the repository it runs in and the configured worktrees root, and escalates once when free space drops below the `--disk-free-gb` threshold (default: config `hostGuard.diskFreeGb`, else 20 GiB). It resets after recovery, so staying below does not alert on every pass; `--disk-path` selects paths explicitly and `--no-disk-alert` disables the check.

It also alerts when the daemon itself holds more than the `daemon mem` limit,
whatever the host level: once per daemon process, then every `--renotify-after`
minutes while it stays over. The alert never restarts the daemon.

## `agentproto host reap-orphans`

```text
agentproto host reap-orphans [--json]
agentproto host reap-orphans --apply --pid <pid> [--pid <pid>...] --reason <text> [--grace <ms>]
```

Stops **agentproto-owned orphans** — processes a dead session left behind (its
adapter-config dir or worktree in their command line, or an
`AGENTPROTO_SESSION_ID` marker in their environment) that now hang off pid 1
and belong to no live session. `host stop-process` refuses these by design, so
this is the operator path for them.

It never kills blind:

1. The default is a **dry run**: it lists the plan the daemon's own attribution
   reports — root pid, pids, command, age, CPU and why it is an orphan.
2. `--apply` requires `--reason` and one `--pid` per root you read in that plan
   (the whitelist). The daemon re-checks each root against a **fresh**
   attribution right before signalling, so a process claimed by a live session
   meanwhile is refused, not killed.
3. It sends SIGTERM to the group, then SIGKILL after `--grace` for survivors.
   Every attempt is logged to `~/.agentproto/host-reap-orphans.log`.

Operator-only: the daemon refuses the route for a caller session, so an agent
cannot run it.

| Flag | Default | Description |
|------|---------|-------------|
| `--apply` | off | Stop the whitelisted roots instead of listing them. |
| `--pid <pid>` | — | A root pid from the dry-run plan; repeat per root (required with `--apply`). |
| `--reason <text>` | required with `--apply` | Why, at most 500 characters. |
| `--grace <ms>` | `5000` | Delay before SIGKILL, 0 to 60000. |
| `--json` | off | Print the daemon's answer as JSON. |

Exit codes: `0` done or nothing to do, `3` refused, `2` daemon unavailable, `64`
bad usage.

## Running `host guard` from cron

`scripts/host-guard.mjs` is the cron wrapper: it finds a CLI and runs
`agentproto host guard` with the same arguments. A cron PATH is minimal and a
checkout's `packages/cli/dist` disappears for the length of every rebuild, so it
tries, in order:

1. `HOST_GUARD_BIN` (an `agentproto` binary, or a `cli.mjs` run with node);
2. the CLI the installed daemon service runs (the launchd plist or the systemd
   unit written by `agentproto daemon install`);
3. the checkout's `packages/cli/dist/cli.mjs`, waiting and re-checking
   (`HOST_GUARD_DIST_RETRIES` x `HOST_GUARD_DIST_RETRY_MS`, default 6 x 5 s)
   while a rebuild is in progress;
4. `agentproto` on PATH.

When none resolves it logs `host-guard: no agentproto CLI found; host guard NOT
run. Tried: ...` and exits 127, so a cron log shows why the guard stopped.

## Command guard (heavy local commands)

The daemon puts a directory of PATH shims first on the PATH of every agent
session it starts, of every worktree `depsCmd` / `setup` hook it runs, of
`command_execute` and cron `command` jobs, and of the `ui.build` of an app (also
under `agentproto app serve`, when the shims are installed). The terminals the
daemon opens (`terminal_start`, the terminal panel, a restart into a terminal)
get them too, once the shims are installed (the first agent session or hook
installs them). A Claude Desktop session gets them through the opt-in
[`hook command-guard`](hook.md#hook-command-guard). The shims cover `pnpm`, `npm`, `yarn`, `npx`, `turbo`, `tsup`, `tsc` and `vitest`.
Each call is classified; only a **heavy** one is ever held:

| Heavy | Light (never held) |
|-------|--------------------|
| install / `add` / `ci`, `pnpm gate` | anything else (`lint`, `dev`, `--version`...) |
| `build`, `test`, `check-types`, `typecheck`, `type-check` with no package filter, or with `-r` | the same with one glob-free `--filter`/`-F` |
| `turbo run build\|check-types\|typecheck\|test` from the repo root, no filter | with a glob-free `--filter`, or run from a package directory |
| `tsup` | `--watch` |
| `tsc -p`, `tsc --build`, bare `tsc` | `tsc <file.ts>...`, `--watch` |
| `vitest run` with no file; bare `vitest` outside an interactive terminal | a file filter, `related`, `--project`, watch mode (bare `vitest` in a terminal) |

`npx <tool>`, `pnpm exec`, `pnpm dlx` and an implicit bin (`pnpm tsc`) are
judged by the tool's own row. A filter containing `*` is not a scope, and
neither is a dependency-graph selector (`<pkg>^...`, `<pkg>...`, `...<pkg>`):
it builds a set of packages, so it is heavy and takes one slot for the run.

**Broad commands.** A heavy command that spans the whole workspace is
**broad**: unscoped `turbo run build|check-types|typecheck|test` from the repo
root, anything with `-r`, and an unscoped `build` / `test` / `check-types` run
from a workspace root (the directory holding `pnpm-workspace.yaml`, or the root
`turbo.json`; a package-level `turbo.json` that `extends` the root does not
count). That work belongs on CI. In `active` mode the shim refuses a broad
command at once, with no wait and no slot, and says what stays allowed: one
package (`--filter <pkg>`), one test file, a dependency build
(`turbo run build --filter <pkg>^...`). Installs are never broad: they queue.

**Saturated host.** Either a 1-minute load above 1.5 per core, or
memory exhausted: on Linux swap at least 95% used and available RAM at most 5%
at the same time, and on macOS the `memory_pressure` free percentage at most
5% (swap is reported in the journal but never causes saturation there). These
are the limits `host health` grades `mem pressure` CRIT on; high swap alone
does not count, and on Linux a host with no swap configured counts on RAM
alone. The shim measures load and memory itself, with
no daemon round trip; a probe that fails counts as healthy. The host guard
marker (`~/.agentproto/host-guard/state.json`) does not hold a command: it is
also armed for causes unrelated to load or memory. Its verdict is only recorded
in the journal. `pnpm gate` still refuses to start on it.

**Modes.** `observe` (default) only journals what it would have done. In
`active` mode a heavy command on a saturated host, or when every slot is taken,
**waits**: it prints one line naming the reason and the commands holding the
slots, re-checks every few seconds, and runs as soon as health and a slot allow.
After the max wait it exits 75, the code `pnpm gate` uses for "busy, not run";
a broad command is refused with the same code. An error inside the guard lets
the command through, journaled, except for an install, which is refused with
exit 1. `off` passes everything through.

**Chrome (macOS).** A session whose commands run under an OS sandbox cannot
start Chrome: the launch aborts inside the sandbox and macOS shows the operator
a crash dialog. On macOS the shim directory therefore also holds `google-chrome`,
`google-chrome-stable`, `chrome`, `chromium`, `chromium-browser`, `open` and
`chrome-headless-shell`. A spawn the daemon confines, and one whose adapter
confines its own commands, tells its sessions so with
`AGENTPROTO_CHROME_BLOCKED` (`app`: the Chrome app bundles abort here, the
downloaded headless shell runs; `all`: nothing called Chrome runs, and every
Chrome driver variable — `AGENTPROTO_CHROME_PATH`, `CHROME_PATH`,
`PUPPETEER_EXECUTABLE_PATH`, `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` — points at
the guard's refusing `chrome-headless-shell` instead of the shell). Each of
those shims then answers one line naming the daemon tool to call instead,
`page_render`, and exits 75; the journal records the name alone, never the
arguments. This refusal is not a load decision: no wait, no slot, no operator
exception, and no mode softens it. Every other session — no marker — is handed
the real binary, unchanged, so the shims never stop a browser the operator
opened, nor a session that can start Chrome. What a PATH shim cannot see stays
as it was: a full path (`/Applications/Google Chrome.app/...`), Playwright's
`channel: "chrome"`, and any Chromium browser whose name is not in that list
still abort if they are launched inside a sandbox. Clearing the marker in a
session restores the attempted launch: this is a refusal with a message, not a
confinement.

**Wait of a session's own commands.** The daemon sets
`AGENTPROTO_COMMAND_GUARD_TOP_WAIT=90` in the env of the agent sessions it
starts, and `hook command-guard` in Claude Desktop sessions: a command the
session runs itself waits at most 90 s, less than the tool timeout of the agent
CLI. The shim removes the variable from the env of the
commands it runs, so inner tasks keep the full max wait, and ignores it for
installs. Setup hooks do not get it.

**Codex sessions.** Codex runs each command in a login shell and replays the
shell's startup files, which puts the real tools back ahead of an inherited
PATH. For a guarded session the harness therefore also sets
`shell_environment_policy.set.PATH`, in the session's own `CODEX_CONFIG`, to the
PATH the daemon computed. Codex merges it key by key over
`$CODEX_HOME/config.toml`: that file is only read, and the other variables of
your `[shell_environment_policy.set]` table still apply. A `PATH` you set in
that table stays, behind the shims. A guard variable
(`AGENTPROTO_COMMAND_GUARD*`, `AGENTPROTO_GH_PROVENANCE*`) set there, for the
Codex app for instance, does not apply to a guarded session: it keeps the values
the daemon gave it, or the host's settings. The directory of the daemon's own
`node` is added last when missing. Nothing is set when the guard is off or the
shims could not be prepared. The mode is the host's, like any agent session.

Inside Codex's own sandbox (`workspace-write`, `read-only`) a command cannot
write under `~/.agentproto`: a saturated host and a broad command are still
refused, but the command takes no slot and is not journaled. With full access it
behaves like any other session.

**Terminals.** A terminal of the daemon gets the shims like any other session and
follows the host command-guard mode (`~/.agentproto/command-guard/mode`). The
session environment cannot disable or redirect the guard; only the operator can
grant a pid-bound, time-limited exception (`agentproto host guard-exception`).
This includes an agent CLI started in a terminal (`claude`, `codex`...). `gh`
stays the plain `gh`.

**Wait of a daemon feature.** `ui.build` waits at most 60 s of its 180 s. A
`command_execute` or cron command waits at most half its `timeoutMs`, so a wait
ends in exit 75 rather than in a timeout. Both are SHORTER ceilings: neither
ever raises the max wait set on the host, and the guard takes whichever is
smaller. Broad policy is not a per-command setting — an app whose build spans
the workspace is queued when the host's `broad` file says `queue`, refused when
it says `deny`, because a command that could ask for `queue` would lift that
refusal for every session.

**Exception.** Only the operator lets a session past the guard, from their own
terminal (not from a daemon session):

```sh
agentproto host guard-exception --session sess_1234 --reason "release hotfix"   # 60 min
agentproto host guard-exception --session sess_1234 --reason "..." --minutes 15
agentproto host guard-exception --session sess_1234 --revoke
```

It writes `command-guard/exceptions/<session>.json` in the daemon's home, bound
to the process the daemon records for that session: the guard applies it only to
commands running under that process, so a restarted session needs a new one. No
environment variable grants an exception (`AGENTPROTO_COMMAND_GUARD_ALLOW` is
ignored: a script that set it must be changed), and a command detached from its
session loses it. Each exception granted or revoked is written to the guard's
journal (`exception-granted`, `exception-revoked`). A heavy command
under an exception does not wait. It takes a normal slot when one is free, else
one of 4 overflow slots, a separate pool that never delays another command; when
those are taken too, it runs without a slot. An install only skips the
saturated-host check: it still queues for its slot. Commands with no daemon
session (a Claude Desktop session, a plain shell) have no per-session exception.

**What this does not protect.** The guard is a regulation aid, not a security
boundary. Mode, home, policy (slots, broad policy, heavy packages, waits) and
load/memory facts are read from the host-owned configuration and the system only;
the session environment cannot change them. A session with an unconfined shell
still runs as the same user as the daemon: it can write in the daemon's home, or
not go through the shim at all. Only a confined session (no write access to the
agentproto home) cannot create an exception for itself, and confinement is what
to use when a command must really be impossible.

**Slots.** At most N heavy commands run at once, machine-wide (default 2). A
slot is a lock directory holding its owner's pid: a killed command never leaks
one, the next waiter takes it over. A command started under an admitted one
(say the `pnpm` calls of a `turbo run build`) passes without a slot. The shim
sets `AGENTPROTO_COMMAND_GUARD_ADMITTED` in its child env for compatibility, but
does not trust that marker as proof (a session can forge it). Nested admission
is proven host-side: a live slot/overflow holder or a shim-written admission
record under the daemon home whose pid is an ancestor. When ancestry cannot be
proven, the command is not treated as nested (fail closed). A repo with turbo
`"envMode": "strict"` should still add `AGENTPROTO_SESSION_ID` to
`globalPassThroughEnv` for the journal.

**Settings.** Each is read on every call from a one-line host config file in
`~/.agentproto/command-guard/` (or the built-in default). Session environment
variables are not read for policy or load/memory facts, and the three wait
variables are read only as a shorter ceiling:

| Setting | File | Default |
|---------|------|---------|
| mode (`off`, `observe`, `active`) | `mode` | `observe` |
| slots | `slots` | `2` |
| max wait, seconds (`0` refuses at once) | `max-wait` | `480` |
| max wait of a session's own command, seconds (never raises the max wait) | `top-wait` | `90` in agent sessions, else unset |
| wait on a saturated host, seconds (never raises the max wait) | `host-wait` | `20` |
| broad commands (`deny` refuses at once, `queue` holds them like any heavy one) | `broad` | `deny` |
| packages whose type check is heavy even under a `--filter` (names, `none` for no package) | `heavy-packages` | `@agentproto/runtime` |
| load and memory facts, replacing the measured ones (tests, pinning a threshold) | `load` (`<load1>,<cores>`), `memory` (`<swap%>,<available%>`) | measured from the OS |
| which `ps` the guard runs, as an absolute path (`none`: this host has none, so process ancestry comes from `/proc` where it exists) | `ps-path` | `/bin/ps`, else `/usr/bin/ps` |

```sh
echo active > ~/.agentproto/command-guard/mode     # switch every session to active
echo 3 > ~/.agentproto/command-guard/slots
```

`AGENTPROTO_COMMAND_GUARD=off` in the daemon's own environment removes the
shims from sessions spawned afterwards. A daemon started by hand from a Claude
Desktop shell (caller `desktop`) drops that shell's
`AGENTPROTO_COMMAND_GUARD_CALLER`, `AGENTPROTO_COMMAND_GUARD_TOP_WAIT`,
`AGENTPROTO_GH_PROVENANCE`, and `AGENTPROTO_COMMAND_GUARD` when it is `observe`.

**Journal.** Decisions are appended to
`~/.agentproto/command-guard/journal.jsonl`: command, session, caller
(`AGENTPROTO_COMMAND_GUARD_CALLER`), cwd, parent pid, `--filter` values, class,
host guard verdict, load, swap and RAM (with `memSource`: `memory_pressure`,
`vm_stat` or `meminfo`), kernel memory pressure level (macOS),
saturation `reasons` (`load`, `memory`), slot, wait seconds, and the decision:
`allow`, `queued`, `deny`, `nested`, `bypass`, `would-deny`, `would-queue`,
`pass` (a targeted command, or a failed `ps` lookup) or `error`. Two more lines
share the decision's `attempt` id: `phase: "waiting"` when a wait starts, so a
killed waiter leaves a trace, and `phase: "finished"` with `runMs` and the exit
code when the command ends. An accepted command run under an exception keeps
its `reason`, whatever the decision;
`bypass` means a wait or a refusal was really skipped. The full command line and environment values are
never written. A command that is neither heavy nor targeted (`lint`, `dev`...)
is not journaled.

`caller` is null unless whoever started the command sets
`AGENTPROTO_COMMAND_GUARD_CALLER`. These producers do:

| `caller` | Producer |
|----------|----------|
| `ui-build` | an app's `ui.build`, run by the daemon, `app serve` or `app pack` |
| `command-execute` | the `command_execute` tool and cron `command` jobs |
| `desktop` | a Claude Desktop session with `hook command-guard` |
| `terminal` | a terminal opened by the daemon |

Agent sessions and worktree setup hooks leave it null; `session` names them.

The shims only see a command resolved through PATH: an absolute path, an alias,
or a tool a package script runs from `node_modules/.bin` is not seen (those run
inside an admitted package-manager command anyway).

Startup files decide in two more cases:

- An interactive or login shell in a terminal can put its own tools back in
  front of the shims (`path_helper`, `nvm`, Homebrew in `~/.zprofile`...). The
  guard does not fight that: those commands are not seen. The same goes for the
  commands of a `codex` started in a terminal.
- The commands of a guarded Codex session see the daemon's PATH, not the one
  your startup files build: a directory only those files add is missing. Add it
  to the PATH of the daemon, or set `PATH` in `[shell_environment_policy.set]`
  of `$CODEX_HOME/config.toml`. A `PATH` set there by a project's own
  `.codex/config.toml` is replaced. When Codex runs a login shell without its
  shell snapshot, startup files can still put the real tools back in front.
