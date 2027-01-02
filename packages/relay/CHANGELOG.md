# @agentproto/relay

## 0.2.1

### Patch Changes

- 9ef9da3: Require an auth token when starting the daemon on a non-loopback bind address, and raise the minimum `ws` dependency to `^8.23.4`. Box and Daytona sandboxes created by an earlier version have no daemon token, so reconnecting to them is now refused: recreate them (nothing is deleted automatically).

## 0.2.0

### Minor Changes

- 032f25c: The clients that need the daemon's bearer token now look first at the daemon's own entry in its home (`$AGENTPROTO_HOME/daemons/<port>.json`, else `~/.agentproto/daemons/<port>.json`) and use a workspace `runtime.json` only as a fallback. A `runtime.json` that carries no token no longer gives an endpoint without one when the entry for that port has a token.

  A token is only used for the daemon it belongs to: the entry must name the port being dialled, its pid must be alive, and the address must be one the daemon can be reached at: loopback for a daemon bound to loopback, the bind itself for a daemon bound to one address, and, for a daemon that listens on every interface, loopback, the wildcard address it was discovered at, an address of this machine or its name. The workspace fallback checks the address before it asks the server anything. With `AGENTPROTO_DAEMON_URL` and no token, the token of the entry for that port is used for a local address, and none for any other. The relay, the VS Code extension, the mastra agent adapter, the CLI (for the home `runtime.json` too) and the repository's daemon scripts follow `$AGENTPROTO_HOME` instead of assuming `~/.agentproto`. With `AGENTPROTO_DAEMON_URL` set to a remote address, no workspace file is read for a token. The action and the conformance runner only take a token from an entry written by the daemon process they started. The 401 help messages point at the daemon's entry. The daemon itself is unchanged.

## 0.1.11

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.

## 0.1.10

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).

## 0.1.9

### Patch Changes

- 7544250: Answer the terminal queries a PTY child sends (device attributes, XTVERSION, cell size, mode state, graphics probe). The most recently attached terminal answers them; the other clients get the output without the queries, so the child never receives two replies. With no terminal attached, the daemon answers a minimal set itself. New config keys `sessions.terminalQueries` (`auto` | `off`), `sessions.terminalGraphics`, `sessions.terminalCellSize` and `sessions.terminalName` (env `AGENTPROTO_PTY_QUERIES`, `AGENTPROTO_PTY_GRAPHICS`, `AGENTPROTO_PTY_CELL_SIZE`, `AGENTPROTO_PTY_TERMINAL_NAME`). `WS /sessions/:id/pty?answers=0` attaches a client that never answers queries; the read-only CLI mirror, the terminal panel and the relay's input delivery use it. The PTY resize now passes the window pixel size; node-pty applies it from 1.2 on, and the installed 1.1 keeps `ws_xpixel`/`ws_ypixel` at 0.

## 0.1.8

### Patch Changes

- 89258dd: Weekly dependency refresh (minor-patch).

  Held back: `@mastra/code-sdk` stays at 1.14.0 via a root `pnpm.overrides` entry.

  From 1.16.0, `@mastra/code-sdk` declares `@mastra/core` as a peer (`>=1.80.0`)
  instead of an exact dependency, so pnpm binds it to this workspace's deliberately
  pinned `@mastra/core@1.66.0` — a version whose "exports" map does not define the
  `./knowledge` subpath that code-sdk's dist imports, which makes importing
  `@agentproto/adapter-mastracode-inprocess` (and every CLI test that imports it)
  fail with `Package subpath './knowledge' is not defined by "exports"`. 1.14.0 is
  the resolution this lockfile already proved green, so the hold pins it exactly
  rather than float onto an untested 1.15.x. Lift the hold once the
  mastracode-inprocess adapter moves to a `@mastra/core` that exports
  `./knowledge` (>= 1.78.0).

## 0.1.7

### Patch Changes

- b211901: `POST /remote/enable`, `POST /remote/disable` and the mutating `/tunnels*` routes (create, delete, revoke, hostnames, login, provider credentials) now take the same gate as the mutating `/sessions/*` routes: a foreign browser Origin is refused, the per-boot token (or an allowlisted Origin) is required, and POST, PUT and PATCH must send `content-type: application/json` (415 otherwise). `GET /remote/status` and the read-only `/tunnels` routes are unchanged. `agentproto-relay --tunnel` now sends the daemon token on `POST /tunnels`; the `agentproto remote` and `agentproto tunnel` commands already did.

## 0.1.6

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.

## 0.1.5

### Patch Changes

- 0dd095d: Fix daemon crash when a rendezvous/tunnel/terminal-input WebSocket dial is aborted or times out while still connecting: keep a permanent `error` listener on the socket and use `terminate()` for a CONNECTING socket, so the late "closed before the connection was established" error becomes a normal dial failure instead of an unhandled `error` event that crashes the process.

## 0.1.4

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)

## 0.1.3

### Patch Changes

- e68c999: Weekly minor/patch dependency bump (w33). Fixes `TUI` class → `TuiMainScreen` rename from `@earendil-works/pi-tui` 0.84.1.

## 0.1.2

### Patch Changes

- 04aedad: Weekly dependency bump with semver-safe minor/patch updates across 18 packages. Includes Mastra ecosystem update (1.31-1.48.x → 1.52.1), Claude SDK patch (0.3.200 → 0.3.220), build tool updates (turbo, tsx), and general dependency maintenance (yaml, ws, react, etc.). All changes verified to pass build, test, and type checks.

## 0.1.1

### Patch Changes

- 7b53b8c: Relicense all packages from MIT to Apache-2.0

## 0.1.0

### Minor Changes

- 611ce4c: Add @agentproto/relay: webhook-to-session relay with fixed target, bearer auth, and rate limiting
