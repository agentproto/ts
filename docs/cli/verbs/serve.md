# `agentproto serve`

```text
agentproto serve [--workspace <dir>] [--port <n>] [--bind <ip>]
                 [--profile <name>]
                 [--connect <url> [--token <jwt>] [--label <name>]]
                 [--allow-origin <url> …] [--auth-token <token>]
                 [--interactive | -i]
```

Runs the agentproto daemon in the foreground. Boots a local HTTP
gateway (sessions, MCP, events SSE, optional PTY WS) on `--port`
(`--port` > `AGENTPROTO_DAEMON_PORT` > `daemon.port` in config > `18790`) and, if `--connect <url>` is set, opens an
outbound WebSocket tunnel to a host so cloud-side operators can drive
this machine.

For running it as an OS-managed background service, see
[`daemon.md`](./daemon.md) — same binary, same flags, just wrapped in
launchd / systemd.

## Flags

| Flag | Default | Purpose |
|------|---------|---------|
| `--workspace <dir>`, `-w` | `process.cwd()` (or `daemon.workspace` in config) | Workspace directory the daemon binds to. Must exist + be a directory. |
| `--profile <name>` | — | Load a `profiles[]` bundle from `~/.agentproto/config.json` instead of the top-level keys. |
| `--port <n>`, `-p` | `AGENTPROTO_DAEMON_PORT`, then `daemon.port`, else `18790` | HTTP port. Precedence: `--port` > `AGENTPROTO_DAEMON_PORT` > config `daemon.port` > `18790`. |
| `--bind <ip>`, `-b` | `127.0.0.1` | Bind address. Non-loopback binds (for example `0.0.0.0` for LAN reachability) require an auth token (`--auth-token` or `daemon.authToken`). |
| `--connect <wss-url>`, `-c` | _off_ | Tunnel host URL. When set, daemon connects outbound and adopts every cloud-driven spawn into its local registry. |
| `--token <jwt>`, `-t` | _from credentials.json_ | Tunnel bearer. See resolution order below. |
| `--label <name>`, `-l` | `username@hostname` | Friendly label sent in tunnel hello frames. |
| `--allow-origin <url>` (repeatable) | _localhost only_ | Browser origins trusted to drive mutating routes + the PTY WS. Merged with `daemon.allowedOrigins` from config. |
| `--auth-token <token>` | — | Bearer token gating the gateway itself (or `daemon.authToken` in config). Distinct from `--token`, which is the tunnel bearer for `--connect`. |
| `--interactive`, `-i` | off | Chain `agentproto sessions --watch` as a child in the same terminal — quit the TUI to tear the daemon down. |

### Token resolution (`--connect` mode)

1. `--token <jwt>`
2. `$AGENTPROTO_TOKEN`
3. `~/.agentproto/credentials.json[<host>]` (set by
   [`auth login`](./auth.md))

If the credential is expired and stores a `refreshToken`, `serve` first
tries a silent non-interactive refresh. It only warns and recommends
`agentproto auth login --host <host>` when that refresh fails.

### Origins

By default, any `Origin` that resolves to `127.0.0.1:*` /
`localhost:*` is trusted, plus anything in `--allow-origin` and
`daemon.allowedOrigins`. Set `daemon.strictOrigins=true` (via
[`config`](./config.md)) to drop the localhost default and trust
**only** the explicit allowlist — for hardened / shared-host setups.

The Bearer-token check on `/mcp` and other routes is independent of
the Origin check — a valid token bypasses the Origin allowlist.

### Framing the app page

`GET /apps/:appId/ui` may only be framed by itself, `vscode-webview:` and
`vscode-file:` by default. To let a browser-based Telegram client open an app
link inside its Mini App iframe, add its origins:

```bash
agentproto config set daemon.frameAncestors https://web.telegram.org,https://webk.telegram.org,https://webz.telegram.org
```

then restart the daemon. Without this, Telegram Web shows "refused to connect"
for the link while a top-level tab opens it fine. Only exact
`https://host[:port]` origins (and custom schemes such as `vscode-webview:`)
are accepted; `*`, wildcards, bare `https:`, paths and non-loopback `http://`
are dropped with one warning line each on the daemon log. `*` is refused on
purpose: the page injects the tool-call bridge, so any page allowed to frame
it could drive it. This is a separate list from `daemon.allowedOrigins`, which
governs who may call the daemon, and it is not the app's own
`ui.csp.frameDomains` (frames the app itself embeds).

## Modes

### Local-only

```bash
agentproto serve
agentproto serve --workspace ~/code/my-project --port 18791
```

No tunnel, no `--connect`. Local clients (web spawn dialogs running
in the browser, `agentproto sessions`, MCP clients) resolve the same
port precedence (`--port` > `AGENTPROTO_DAEMON_PORT` > `daemon.port` > `18790`)
and talk to `http://127.0.0.1:<port>`. A session started with its own
`AGENTPROTO_HOME` or `HOME` can set `AGENTPROTO_DAEMON_PORT` to reach its own
daemon; writes to a daemon that reports another home in `/health` are
refused unless the target is explicit (`AGENTPROTO_DAEMON_PORT` or
`AGENTPROTO_DAEMON_URL`). `AGENTPROTO_PORT` is the per-service port of worktree
services and is not read for the daemon. Discover the URL + token from
`~/.agentproto/daemons/<port>.json` (written at boot; `$AGENTPROTO_HOME/daemons/<port>.json` when that is set).

### Tunnel

```bash
agentproto auth login --host wss://example.com
agentproto serve --connect wss://example.com/api/v1/agentproto/tunnel
```

Boots the same local gateway *and* opens a WS to the host. Every
tunnel-driven spawn is also registered locally — operators dispatching
from the cloud land in the same `/sessions` list as local ones, so
the LocalDaemonSessionsCard, `agentproto sessions`, etc. all see them.

Reconnect-with-backoff (1s → 30s ceiling) is built in. The local
gateway stays up across reconnects; only the WS cycles. Keep-alive
pings every 30s prevent reverse-proxies (Cloud Run, …) from closing
idle sockets.

#### End-to-end encryption (`tunnel.e2e`, opt-in)

By default the tunnel carries `agentproto/tunnel/v1` frames in
**plaintext** — the host terminates the WS and sees every spawn,
stdout byte, and HTTP relay. Set `tunnel.e2e = true` in
[`config`](./config.md) (per-profile) to encrypt the tunnel
end-to-end, so even the trusted host loses plaintext visibility:

```jsonc
// ~/.agentproto/config.json
{
  "tunnel": {
    "host": "wss://example.com/api/v1/agentproto/tunnel",
    "token": "apt_…",   // REQUIRED — the E2E handshake authenticates on it
    "e2e": true
  }
}
```

How it works: right after the WS opens — before any tunnel/v1 frame —
the daemon and host run a short **token-authenticated ephemeral
handshake** (X25519 + HKDF-SHA256, keyed by `sha256(tunnel.token)`),
then wrap every frame in an AES-256-GCM box. The ephemeral exchange
gives forward secrecy; binding the key schedule to the pre-shared
`tunnel.token` authenticates both ends (a middle without the token
derives different keys and is rejected **at handshake time**, not
mid-stream). The `hello`, spawns, stdout, and HTTP relay all travel
as ciphertext; a WS terminator sees only opaque envelopes, their
sizes, and their timing.

**The host must also support it.** E2E is negotiated: the daemon
offers it only when `tunnel.e2e` is set, and encrypts only if the host
answers the handshake. Against a host that doesn't (an older host),
the daemon transparently **falls back to the plaintext tunnel** after a
brief negotiation timeout — nothing breaks. With `tunnel.e2e` unset,
the behaviour is byte-identical to today. A wrong `tunnel.token` on
either side (or a tampered handshake) fails **closed** — the daemon
never downgrades to plaintext, it errors and reconnects.

Requires a `tunnel.token` (the shared secret the handshake binds to);
if e2e is set without one, the daemon warns and stays plaintext.

### Interactive (`--interactive` / `-i`)

```bash
agentproto serve --workspace ~/code --interactive
```

Spawns the watch TUI as a child after boot, inheriting stdio. Quitting
the TUI (q / Ctrl-C) tears the daemon down. Use the PTY-attach detach
chord (`Ctrl-]` then `q`) to leave the TUI while keeping the daemon
running.

## Boot banner

```text
─ agentproto · gateway up · http://127.0.0.1:18790 ─
  workspace    ~/code/my-project
  bind         127.0.0.1
  pty          enabled (node-pty)
  origins      localhost:* only (default)
  auth         open — loopback only
  identity     shadow (observe only · no refusals)
  endpoints    /mcp · /sessions · /events · /sessions/:id/pty (WS) · /sessions/:id/terminal/input · /sessions/:id (PATCH)
  mode         tunnel → wss://example.com/api/v1/agentproto/tunnel
```

Each line is a quick sanity check:

- `bind` — the resolved bind address this daemon actually listens on,
  not the URL shown in the header.
- `pty` — whether `node-pty` was loadable. Without it, PTY-backed
  session routes return 501. Install with `npm i -g node-pty`.
- `origins` — `STRICT` when `daemon.strictOrigins=true`. Empty
  strict allowlist is highlighted red (everything 401s except
  Bearer-token requests).
- `auth` — `bearer (daemon.authToken)` when `daemon.authToken` or
  `--auth-token` set a gateway token. Otherwise `open — loopback only`
  on a loopback bind, or red `EXPOSED` on a non-loopback bind
  (`0.0.0.0`, `::`, a LAN address) with no token set.
- `identity` — the resolved `defaults.identity.sessionTokens` mode:
  `shadow` (`observe only · no refusals`, the default), `enforce`, or
  `off`. `shadow` counts caller identity at `GET /identity` without
  refusing anything; it is not a delivery mode.
- `mode` — `local-only` or `tunnel → <url>`. When `tunnel.e2e` is
  set, a `· e2e` tag is appended (the encryption is negotiated per
  reconnect; see [End-to-end encryption](#end-to-end-encryption-tunnele2e-opt-in)).

### Shadow, observe and delivery

The banner's `identity` line reports one of three independent
observation switches, not a "delivery shadow" mode:

- **Sentinel routing shadow** (`sentinel.routing.mode: "shadow"`,
  default) logs and stamps the provider the router picks, but does not
  change the provider a sentinel uses or how its events are delivered.
- **Identity shadow** (`defaults.identity.sessionTokens: "shadow"`,
  default) mints per-session tokens and counts verified, claimed,
  mismatching, invalid and anonymous callers at `GET /identity`; it
  refuses nothing.
- **Spawn gate observe** (`defaults.spawn.delegationGate`,
  `profileGate`, `stdioMountGate`, all default `observe`) counts and
  warns on what enforcement would refuse; it changes no spawn decision
  and no delivery.

Delivery urgency is governed separately by `delivery.apply.types` (see
[`session-follow.md`](../guides/session-follow.md#delivery-apply-wakefyidrop-per-event-type)),
which is itself shadow by default unless a type is opted in.

## When to use `serve` vs `daemon install`

- **`agentproto serve`** — run-as-foreground, Ctrl-C to stop. Good
  for development, debugging the tunnel, `--interactive` TUI.
- **`agentproto daemon install`** — same code, run by launchd /
  systemd. Survives logout/login and crashes. Pick this for
  "always-on" tunnels.

Both read the same `~/.agentproto/config.json`.

## Shutdown

`SIGINT`, `SIGTERM`, and `SIGHUP` all trigger a clean shutdown
sequence: stop accepting new requests → close the tunnel → stop the
gateway → delete the daemon's own registry entry and `runtime.json`. The exit banner is
`── shutting down (<signal>) ──`.

## Files written

| Path | What |
|------|------|
| `~/.agentproto/daemons/<port>.json` | Daemon registry entry: `{ port, bind, token, pid, … }`, mode 0600 in a 0700 directory. Other CLI invocations (`agentproto sessions`) read this to talk to the daemon, and it is the only place the per-boot token is kept (the per-boot token is kept in the daemon's own home only). Deleted on clean shutdown, and only by the daemon that wrote it. |
| `<workspace>/.agentproto/runtime.json` | Workspace descriptor: `{ port, bind, pid, … }` without the token. Deleted on clean shutdown, and only by the daemon that wrote it. An older daemon also wrote the token here. |

Stale `runtime.json` files (dead PID) in registered workspaces are
swept at boot — they confuse discovery otherwise.

## Browser observer module (opt-in)

An operator can observe (and transform) every `browser_*` MCP tool call by
pointing `AGENTPROTO_BROWSER_OBSERVER_MODULE` at an absolute path to a
user-owned, non-world-writable module that default-exports
`(api) => void`. The module receives `onAttach` / `onDetach` /
`beforeCall` / `afterCall` for every `browser_*` call, and can transform
`browser_screenshot` images before they reach the caller. Call arguments
are redacted before the observer sees them; with no observer registered
every tool behaves exactly as before.

| Env var | What it sets |
|---------|-------------|
| `AGENTPROTO_BROWSER_OBSERVER_MODULE` | Absolute path to the observer module. Unset (default): no observers. |
| `AGENTPROTO_BROWSER_OBSERVER_REQUIRED` | `1` makes a load failure fatal; otherwise the daemon logs the failure and boots without observers. |

Operators register observers in-process with `registerBrowserObserver` (see
`@agentproto/runtime`); the env var is the CLI-only route for the `serve`
daemon. Never a tool argument, never a workspace file.

## `AGENTPROTO_JOIN` — auto-register as a host at boot

A box daemon (e.g. a CI reviewer sandbox or a cloud computer) can
auto-register itself as a host on a controlling daemon without relaying an
offer URL by hand. Set the `AGENTPROTO_JOIN` env var to a join-token URL
minted by the controlling daemon:

```bash
# On the controlling daemon:
agentproto devices join-token create ci-runner

# On the box daemon's startup env:
export AGENTPROTO_JOIN="agentproto://join?v=2&…"
agentproto serve
```

At boot, if `AGENTPROTO_JOIN` is set, `agentproto serve` dials the minting
daemon, hands over a self-offer URL, and the controlling daemon registers
this box as a host automatically (visible in `agentproto devices list` with
`role: host`). The join is best-effort and non-blocking — a missing, expired,
or revoked token logs a warning but never prevents the daemon from booting.

Optional companion env vars let the box report metadata to the controlling
daemon:

| Env var | What it sets |
|---------|-------------|
| `AGENTPROTO_JOIN_NAME` | Display name for the registered host device. |
| `AGENTPROTO_JOIN_PROVIDER` | Self-reported sandbox provider (e.g. `box`, `e2b`). |
| `AGENTPROTO_JOIN_SANDBOX_ID` | Self-reported sandbox ID. |
| `AGENTPROTO_JOIN_LABELS` | Comma-separated `key=value` pairs, e.g. `env=prod,region=us-east-1`. |

Mint and manage join tokens with
[`agentproto devices join-token`](./devices.md#join-token).
