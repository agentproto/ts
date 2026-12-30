# `agentproto daemon`

```text
agentproto daemon install [--dry-run]   register service + start it (macOS launchd, Linux systemd --user, Windows Task Scheduler)
agentproto daemon uninstall             stop + deregister service (from another HOME: only stop this HOME's daemon)
agentproto daemon start                 start the service (idempotent; never kills healthy)
agentproto daemon restart               kill + relaunch the service (from another HOME: only stop this HOME's daemon)
agentproto daemon stop                  stop the daemon (registered service when this HOME owns it, else this HOME's daemon by pid)
agentproto daemon status [--json]       installed? running? /health reachable?
agentproto daemon autostart on|off      launch at logon or not (never starts or stops the daemon)
agentproto daemon logs [--lines <N>]    tail daemon.log
```

Runs `agentproto serve` as a background service via the host's
service manager. Today: **macOS launchd**, **Linux systemd --user**
(with a detached-serve pidfile fallback when the box has no usable
systemd user session) and **Windows Task Scheduler** (per-user
scheduled task at logon, with a Startup-folder fallback when group
policy refuses the task).

The daemon picks up its config from `~/.agentproto/config.json` via
`daemon.*` keys. Configure once, then `daemon install` captures the
snapshot into the plist (Linux: the unit's `ExecStart`; Windows: the
launcher `.cmd`). Re-run `install` after any config change.

Logs (stdout + stderr) go to `~/.agentproto/daemon.log`.

## Platform notes

- **macOS:** plist at `~/Library/LaunchAgents/sh.agentproto.plist`.
  `RunAtLoad=true`, `KeepAlive` is **crash-only** (`SuccessfulExit=false`),
  `ProcessType=Interactive` (so it stays alive at user login and across
  login/logout). Crash-only means a clean exit-0 stays settled, while a
  crash respawns automatically. The plist's `ProgramArguments` is `[node,
  cli.mjs, serve, …flags]`, computed from `process.execPath` +
  `process.argv[1]` of the install invocation — so the daemon runs on the
  same Node binary that ran `daemon install` (works correctly with `nvm` /
  `fnm` / Homebrew).
- **Linux:** `systemd --user` when the session has a usable user
  manager: a generated `~/.config/systemd/user/agentproto.service`
  whose `ExecStart` is the same `[node, cli.mjs, serve, …]` argv
  snapshot the plist/`.cmd` use, with the same captured (and
  start/restart-self-healed) `Environment=PATH`, and stdout+stderr
  appended to `~/.agentproto/daemon.log`. `install` writes the unit,
  reloads systemd and enables the service. When an existing unit changes,
  `install` announces and requests a restart. `start`/`restart`/`stop`
  map to `systemctl --user start` / `restart` / `stop`, and `status`
  shows unit + active state + `/health`. **No usable systemd user
  session** (containers, minimal VMs, E2B sandboxes — `systemctl`
  missing or `systemctl --user` cannot connect): every verb falls
  back to a detached `serve` managed through a pidfile at
  `~/.agentproto/agentproto-daemon.pid`, so
  `install`/`start`/`stop`/`restart`/`status` still work (and never
  exit 2); `status` names which mode is active. On headless boxes,
  **lingering** decides whether the service survives logout:
  `install` and `status` print a note when
  `loginctl enable-linger $USER` is off (they never run it for you).
- **Windows:** `agentproto daemon install` registers a **per-user
  scheduled task** (`schtasks /Create /TN agentproto-daemon /SC ONLOGON
  /F`) whose action is the hidden WScript supervisor
  `wscript.exe //B //Nologo "~/.agentproto/agentproto-daemon.vbs"`.
  The supervisor runs the generated
  `~/.agentproto/agentproto-daemon.cmd` launcher with window style 0
  (`WshShell.Run(..., 0, True)`), so neither cmd, node nor console
  children open a visible console window. The `.cmd` captures the same
  `node cli.mjs serve …` argv snapshot the macOS plist does, the same
  captured PATH, and `daemon.env` variables (values containing `"` or
  `%` are omitted on Windows because cmd cannot preserve them literally
  in a `set` line), and merges stdout+stderr into
  `~/.agentproto/daemon.log` (rotated in place by `serve`, bounded to
  20 MiB × 4 files). `install` then starts the task once.

  The supervisor is **crash-only** like launchd's `SuccessfulExit=false`
  and systemd's `Restart=on-failure`: a clean exit 0 stays settled,
  while a non-zero exit restarts the launcher with exponential backoff
  (2 s doubling up to 60 s, reset after a stable 60 s run). An explicit
  `agentproto daemon stop` writes `~/.agentproto/agentproto-daemon.stopped`
  before ending the task; the supervisor checks that marker before
  launching, after exit and during backoff, and exits instead of
  resurrecting the daemon. `start`, `restart` and `install` remove the
  marker. `start`/`restart` also detect an older install whose task
  still points at the `.cmd` launcher and re-register the task with the
  hidden supervisor (and rewrite an old simple Startup shim / remove
  the legacy Startup `.cmd`), so upgrading leaves exactly one launcher.
  `restart` writes the marker, ends the task, kills any surviving node
  child that still owns the port, migrates the definition, clears the
  marker and starts the task again. `stop` maps to `/End` (plus killing
  the node child if it survived); `status` queries the task and probes
  `/health` with the same three-part shape as the macOS branch. The
  task runs at user logon, so the daemon survives closing the terminal
  window.

  A per-user ONLOGON task normally needs no admin rights. **A managed
  enterprise account can still be refused by group policy**, where
  `schtasks /Create` exits non-zero (typically `Access is denied`,
  localized in the display language). When that happens, `install` falls
  back to the same hidden supervisor copied to
  `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\agentproto-daemon.vbs`.
  That needs no admin rights and creates no scheduled task; any legacy
  Startup `.cmd` launcher is removed so the two autostart mechanisms
  never coexist. `install` also launches the supervisor immediately, so
  it leaves a running daemon rather than only a next-logon promise. In
  this mode `start`/`restart` launch that hidden supervisor (after
  migrating/removing old launchers; `restart` uses the stop marker to
  stop the old supervisor cleanly), `stop` writes the marker and kills
  the daemon process tree, `status` says
  `startup fallback ... not a scheduled task`, and `uninstall` stops the
  process and removes every generated launcher/supervisor file. The
  fallback is used only after `schtasks /Create` fails; a successful task
  registration removes any stale Startup launcher.

## Daemon environment

Set a variable with `agentproto config set daemon.env.<NAME> <value>`, then
run `agentproto daemon restart`. On Windows, run `agentproto daemon install` before restarting.
Service launchers use the configured values
in preference to inherited ones. When you run `agentproto serve` by hand,
an existing variable in your environment takes precedence, including an empty
value. Spawned harnesses inherit the daemon's environment, with session-specific
variables taking precedence. The launcher manages `PATH` and `HOME`.

- Linux writes these variables into the owner-only systemd unit or passes them
  directly to the detached process when there is no user manager. The unit
  rejects values containing line breaks. `start` can refresh an installed
  unit while leaving its running process in place.
- macOS writes the values into the launchd plist. If the generated definition
  changes, `start` can reload the launchd job and replace the running process.
- Windows writes supported values into the launcher at install time. Re-run
  `daemon install` to update the launcher before restarting. The underlying
  `.cmd` format omits values it cannot preserve, including double quotes,
  percent signs and newlines.

Install previews redact configured environment values.

## Subverbs

### `install`

```bash
# Optional: configure first
agentproto config set daemon.workspace /Users/me/code
agentproto config set daemon.port 18791
agentproto config set daemon.allowedOrigins https://example.com
# Optional: let a browser-based Telegram client frame the app page
# (see serve.md, "Framing the app page").
agentproto config set daemon.frameAncestors https://web.telegram.org,https://webk.telegram.org,https://webz.telegram.org
# Optional (macOS/Linux/Windows): environment variables for the daemon process.
agentproto config set daemon.env.AGENTPROTO_OPERATOR_APPS @example/console
agentproto config set tunnel.host wss://example.com/api/v1/agentproto/tunnel
agentproto config set tunnel.autoconnect true
# Optional: end-to-end encrypt the tunnel (needs tunnel.token; the host
# must also support it, else the daemon falls back to plaintext).
agentproto config set tunnel.e2e true

agentproto daemon install
```

> **`tunnel.e2e`** wraps the outbound tunnel in an AEAD box negotiated
> from the shared `tunnel.token`, so even the host can't read the
> frames. It is opt-in and negotiated — an older host that doesn't
> advertise E2E keeps working over the plaintext tunnel. See
> [`serve` → End-to-end encryption](./serve.md#end-to-end-encryption-tunnele2e-opt-in).

Writes the plist, runs `launchctl bootout` on any prior version, then
`launchctl bootstrap gui/<uid>`. Service starts immediately because
of `RunAtLoad`.

`--dry-run` prints the would-be plist + the `launchctl bootstrap`
command without touching the filesystem or launchd. Useful for
verifying the captured flags before committing.

`install` also prints the exact `node` + CLI `entry` it captured, and
whether that entry is the published npm install or a **workspace build**
(a monorepo/dev checkout). When it is a workspace build the service would
run that local folder, so it warns loudly with the npm fix:

```text
agentproto daemon: service will run:
  node:    /Users/me/.nvm/versions/node/v22.22.0/bin/node  (nvm, global prefix /Users/me/.nvm/versions/node/v22.22.0)
  entry:   /code/agentproto/packages/cli/dist/cli.mjs
  source:  workspace build (LOCAL FOLDER — not the npm install)
  ! this is a workspace/dev checkout, not the npm-installed CLI — the service
    will run that local folder. To run the published CLI instead:
      npm i -g @agentproto/cli@latest   (then re-run: agentproto daemon install)
```

This is the field-observed failure mode: run `agentproto setup` from a
monorepo checkout and the daemon is installed from the local `dist/` instead
of npm. `agentproto doctor`/`agentproto setup` flag the same thing in their
preflight step.

### `uninstall`

```bash
agentproto daemon uninstall
```

`launchctl bootout` + delete plist. Idempotent — "already absent" is
not an error.

### `start` / `restart` / `stop`

```bash
agentproto daemon start    # launchctl kickstart (idempotent; leaves a healthy daemon running)
agentproto daemon restart  # launchctl kickstart -k (kill + relaunch)
agentproto daemon stop     # launchctl kill SIGTERM
```

On macOS, `start` asks launchd to start the service if it is down. It leaves
a healthy daemon alone when the service definition is current. `restart`
stops the running daemon through
launchd and starts a fresh one — the clean replacement for manually killing
the port. On macOS the launchd stop/start sequence runs in a detached helper
reparented to launchd, so the restart still completes when the command was
launched from inside a daemon session (whose process tree is torn down when
the daemon stops). From a regular terminal `restart` waits for the helper and
reports the new daemon pid; from inside a daemon session it prints a handoff
notice and exits so the session can be stopped cleanly. Crash-only `KeepAlive`
means launchd only respawns the daemon when it exits non-zero; `daemon stop`
sends a single SIGTERM and exits.

`stop`/`restart`/`uninstall` address ONE per-user service. When the current
HOME (or `AGENTPROTO_HOME`) is not the HOME the service was installed under
(the plist/unit's `EnvironmentVariables.HOME`), they leave the service alone
and stop only this HOME's own daemon, by pid (from
`~/.agentproto/daemons/<port>.json`); `--force-service` cannot cross HOMEs.
In that case `restart` does not relaunch the isolated daemon and `uninstall`
deregisters nothing: no service is registered for this HOME. Within the
service's HOME, a port mismatch still refuses unless `--force-service` is
passed. Every stop is traced in `daemon.log` with the requesting pid, its
parent executable and the targeted HOME.

**Sandbox sessions survive a restart.** A session running in a provider box
(`agent_start.sandbox` / `sessions start --sandbox`, e2b/Box/…) is *detached*,
not killed, when the daemon stops or restarts: the host drops its connection
and leaves the box and its agent session running. `restart` prints how many
sessions are being detached before it kickstarts, and after boot waits for the
new daemon's reattach pass and prints the tally:

```
agentproto daemon: 2 sandbox sessions will be detached (box + agent keep running — not killed) and re-attached after boot
agentproto daemon: restarted …
  sandbox:   re-attaching 2 sandbox sessions…
  sandbox:   re-attached 2/2 sandbox sessions
```

The `re-attaching N sandbox sessions…` progress line prints as soon as the new
daemon is up. `restart` waits at most 60 s for the pass; each row is itself
capped at 30 s inside the daemon (`AGENTPROTO_REATTACH_TIMEOUT_MS`). If the pass
hasn't settled by then, `restart` prints the tally so far, notes that the
re-attach pass continues in the daemon, and points at `agentproto daemon status`
(which also shows the re-attach tally next to the sandbox line).

`daemon stop` reports the detached count too. The same counts are on
`GET /health` and the `daemon_health` MCP tool as
`sandboxSessions: { attached, reattach: { detachedAtBoot, reattached, gone, failed, unserved, pending } }`
(`attached` = what a restart *now* would detach; `reattach` = how the booted
daemon's pass went; `unserved` = detached rows in a workspace bucket this
daemon does not serve, left untouched for the daemon that does and excluded
from `pending`). Details, lifetime bound and failure modes:
[sandbox sessions across a daemon restart](./sessions.md#sandbox-sessions-across-a-daemon-restart).
Device-paired sandboxes and local (non-sandbox) sessions keep the old
behaviour: they end as `killed` / `daemon-restart` and are revived by
`resumeSessionsOnBoot`.

`start`/`restart` also **self-heal the service's PATH**: each restart probes
a login shell for the current PATH — `$SHELL -lc` (with a `/bin/sh` fallback)
on macOS and Linux, `cmd /c echo %PATH%` on Windows — and rewrites the launchd
plist, the systemd unit or pidfile-fallback env, or the Windows launcher when
it changed. This removes the need to re-run `daemon install` after installing
new CLI tools (for example via `uv tool install`).

### `status`

```bash
agentproto daemon status
```

Prints a multi-line summary:

```text
agentproto daemon status
  plist:     installed (/Users/me/Library/LaunchAgents/sh.agentproto.plist)
  launchd:   loaded · pid=12345 · state=running
  /health:   ok · v0.20.0 (workspace abc1234, built 2026-09-11T…) · pid 12345 · up 2h  (http://127.0.0.1:18790)
  bin:       /Users/me/.local/share/fnm/node-versions/v22/bin/node /Users/me/.npm/lib/node_modules/@agentproto/cli/cli.mjs
  config:    /Users/me/.agentproto/config.json
  logs:      /Users/me/.agentproto/daemon.log

  recent logs:
    …last 5 lines of daemon.log…
```

The `/health` line now includes **build identity** when the running binary was
built with one: `source` (`workspace` or `published`), short git `sha`, and a
`built` ISO timestamp. This lets you distinguish a workspace distribution from a
published tarball of the same version. `bin` shows the exact Node executable and
script launchd (or the shell) invoked — useful when multiple Node managers are
in play.

When the daemon reports stale environment variables, status lists their names
and prints the restart command.

Exit code is `0` only when plist exists AND launchctl reports the
service loaded. `/health` reachability is informational — it can be
red briefly during a restart without changing the exit code. On Linux
the same rule applies to the active backend: unit installed AND
active (systemd mode), or a live recorded pid (pidfile-fallback
mode); the `mode:` line always names which one you are in.

### `status --json`

One JSON document on stdout, for programs (a tray icon, a launcher) that drive
the daemon through the CLI. The exit code is 0 whenever the document was
printed; read `state`.

```json
{
  "schema": 1, "contract": 1, "platform": "darwin",
  "state": "running",
  "version": "2.3.0", "pid": 4242, "port": 18790, "bind": "127.0.0.1",
  "url": "http://127.0.0.1:18790",
  "serviceInstalled": true, "serviceManager": "launchd",
  "autostart": true, "stoppedByUser": false,
  "daemonEnv": { "applied": ["EXAMPLE_FLAG"], "stale": ["EXAMPLE_MODE"] },
  "uiUrl": "http://127.0.0.1:18790/apps/@agentproto/session-chat/ui/",
  "cli": { "node": "/usr/local/bin/node", "entry": "/usr/local/lib/node_modules/@agentproto/cli/dist/cli.mjs", "version": "2.3.0" }
}
```

`state` is `running` (`/health` answers), `unresponsive` (a live process,
`/health` silent: not the same as stopped), `stopped` (installed, nothing
running) or `not-installed`. `autostart` is `null` when the backend has no
switch (Linux without a systemd user session, the Windows Startup-folder
fallback). `uiUrl` is `null` unless the daemon is running; the CLI picks it
(Session Chat when installed, else the built-in sessions panel).

The optional `daemonEnv` field comes from an authenticated status route.
`applied` lists configured names whose running values match the current config.
`stale` lists configured names whose running values are missing or different.
Both arrays are sorted and contain names only. If the daemon is older,
unreachable or cannot be authenticated, the CLI omits the field.

### `autostart on|off`

Changes only whether the service loads at logon. The running daemon is not
touched: `autostart off` then `autostart on` leaves the same pid.

- macOS: `launchctl disable|enable gui/<uid>/sh.agentproto`. A disabled job
  cannot be bootstrapped, so `start` and `restart` lift the setting for the
  call and put it back.
- Linux: `systemctl --user disable|enable agentproto.service` (no `--now`).
- Windows: `schtasks /Change /DISABLE|/ENABLE`, lifted around `start` and
  `restart` the same way.

### Stopped on purpose, `cli.json`

`daemon stop` writes `~/.agentproto/agentproto-daemon.stopped`. `start`,
`restart`, `install` and a daemon that boots remove it. While it exists,
`mcp-bridge --ensure-daemon` and `mcp-app --ensure-daemon` do not launch the
daemon and say why. On Windows the logon supervisor clears the marker when it
starts (logon, `start`, `restart`), so a stop does not survive a new session; a
stop that arrives while the supervisor runs still ends it.

`serve` and `install` write `~/.agentproto/cli.json` (`node`, `cli`,
`version`, `contract`): a graphical process has no terminal PATH, so it reads
this file instead of guessing where the CLI is.

### `logs`

```bash
agentproto daemon logs              # last 10 lines
agentproto daemon logs --lines 100  # last 100 lines (short: -n 100)
```

Tails `~/.agentproto/daemon.log`.

Two per-request lines are kept short on purpose. `[tool-mode]` is written on
every app tool call whose mode a user pinned or that asks for an approval or a
bypass; a tool running on its own `auto` default gets one line per process.
`[tunnel-http]` is written for every forwarded request except a GET answered
below 400, in full, in under one second (the pair page's polls);
`AGENTPROTO_TUNNEL_HTTP_LOG=all` in the daemon's environment logs those too.

## When to use the daemon vs `serve` directly

- **`agentproto serve`** — run-as-foreground. Good for ad-hoc
  development, debugging the tunnel, the `--interactive` TUI, or
  short-lived test sessions where Ctrl-C should kill everything.
- **`agentproto daemon`** — managed by the OS. Survives logout/login,
  restarts on crash, logs to a file. Use this when you want the
  tunnel "always up" for a hosted agent (Acme, etc.).

Both share the same `config.json` so flipping between them is just
which way you launched.
