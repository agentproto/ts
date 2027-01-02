# @agentproto/pairing-host

## 0.7.1

### Patch Changes

- 329aa6a: Keep early frames until a pair is joined: the rendezvous broker buffers a parked socket's first frames (bounded) and flushes them in order on splice, the WebSocket frame adapter holds frames until the first subscriber and remembers an early close, and the pairing dial adapts inside the open handler so a flushed handshake hello is not dropped.
- af618fc: treat a malformed handshake frame as a failed handshake and refuse a malformed request instead of failing
- 9ef9da3: Require an auth token when starting the daemon on a non-loopback bind address, and raise the minimum `ws` dependency to `^8.23.4`. Box and Daytona sandboxes created by an earlier version have no daemon token, so reconnecting to them is now refused: recreate them (nothing is deleted automatically).
- Updated dependencies [7e04f12]
- Updated dependencies [329aa6a]
- Updated dependencies [af618fc]
- Updated dependencies [820f261]
- Updated dependencies [4e6578a]
  - @agentproto/acp@0.19.0
  - @agentproto/secrets@2.7.1

## 0.7.0

### Minor Changes

- 6d6c4ec: Pairing dial diagnostics and parked-loop visibility: `errMsg` now describes `AggregateError` and empty-message errors (name, code, syscall, `address:port`, and joined child error codes) instead of logging an empty line; the host's rendezvous WebSocket dial applies a connect/handshake timeout and logs timeouts as a distinct failure; a standing dial that succeeds after a failure streak logs the recovery; and the pairing registry exposes the number of loops currently parked at the broker (separate from `online`) in its heap stats, reconnect log, `reconnect()` result, and `agentproto pair reconnect` output (`--json` includes `parked`).

### Patch Changes

- Updated dependencies [02533bd]
- Updated dependencies [52a1d43]
- Updated dependencies [86a79f0]
  - @agentproto/secrets@2.7.0
  - @agentproto/acp@0.18.2

## 0.6.10

### Patch Changes

- Updated dependencies [fae136d]
- Updated dependencies [16ee026]
  - @agentproto/acp@0.18.1
  - @agentproto/secrets@2.6.4

## 0.6.9

### Patch Changes

- @agentproto/secrets@2.6.3
- @agentproto/acp@0.18.0

## 0.6.8

### Patch Changes

- Updated dependencies [42217df]
- Updated dependencies [19d11ce]
- Updated dependencies [a86d48d]
- Updated dependencies [20706e9]
- Updated dependencies [8c3fd6d]
- Updated dependencies [0ed85a7]
- Updated dependencies [1ede049]
  - @agentproto/acp@0.18.0
  - @agentproto/secrets@2.6.2

## 0.6.7

### Patch Changes

- e0ae1b2: Keep app installation links, launch URLs, and scopes within the public gateway prefix. Retry paired browser reads once when the tunnel disconnects.

  Re-arm idle pairing listeners at the minimum delay after a normal park timeout and count those timeouts in daemon diagnostics.

- Updated dependencies [aa12bb3]
- Updated dependencies [eee4912]
  - @agentproto/acp@0.17.5
  - @agentproto/secrets@2.6.1

## 0.6.6

### Patch Changes

- Updated dependencies [53436a9]
  - @agentproto/acp@0.17.4

## 0.6.5

### Patch Changes

- 5afa66e: Say why a pairing channel ended. The WebSocket adapter now reports the close code and reason (or the local reason, such as a keepalive timeout or a decrypt failure) instead of a bare `transport.closed`. The pairing client keeps a small local journal of how its channels ended (close code and reason, keepalive, decrypt error, page lifecycle events, a channel left open by a page or worker that died) and seals it into its next hello. The daemon writes each entry to its log as `[pairing] client-close-reason …`. Diagnostic only; older clients and daemons ignore it.
- cb3b290: The pairing client no longer redials every few hundred milliseconds when a channel dies right after the greeting: the reconnect backoff only resets once a channel has stayed up for 10 s. The daemon's "channel closed" log line now also reports how long the channel lived.
- Updated dependencies [5afa66e]
  - @agentproto/secrets@2.6.0
  - @agentproto/acp@0.17.3

## 0.6.4

### Patch Changes

- e5163eb: Pairing: standing rendezvous sockets now send a keepalive ping (a socket that misses two pongs is terminated and re-dialed), a socket the broker closes on arrival (`token_in_use`) is logged, and `agentproto pair reconnect` (`POST /pairings/reconnect`) re-dials the loops of offline pairings without restarting the daemon.
- 9b14e0b: `@agentproto/provider-kit` exports a typed `loadModule(spec, guard)` and a single `openSqlite()` for `node:sqlite`, replacing the per-adapter copies. The shared `WebSocketLike` now accepts the `ws` library and browser sockets directly, so callers no longer cast.

  Type note: the `WebSocketLike` exported by `@agentproto/acp/tunnel` no longer declares `removeEventListener` (the adapter never called it), so a value typed as that interface can no longer call it.

- Updated dependencies [386d931]
- Updated dependencies [9b14e0b]
  - @agentproto/acp@0.17.2
  - @agentproto/secrets@2.5.1

## 0.6.3

### Patch Changes

- Updated dependencies [63a5f77]
- Updated dependencies [ba7ad47]
  - @agentproto/secrets@2.5.0
  - @agentproto/acp@0.17.1

## 0.6.2

### Patch Changes

- Updated dependencies [4615d68]
- Updated dependencies [56b04d6]
  - @agentproto/secrets@2.4.0
  - @agentproto/acp@0.17.1

## 0.6.1

### Patch Changes

- Updated dependencies [b56dc35]
  - @agentproto/acp@0.17.1
  - @agentproto/secrets@2.3.2

## 0.6.0

### Minor Changes

- 151bc76: Delete revoked pairings outright.

  - `PairingRegistry.revoke(idOrName, { force: true })` keeps no tombstone; on an already revoked pairing it deletes the tombstone. New `purgeRevoked(idOrName?)` drops one or every tombstone at once. Either way the rendezvous connections the tombstone kept open close immediately.
  - Daemon: `DELETE /pairings/:fingerprint?force=1` and `POST /pairings/purge-revoked` (`{ target? }`); the `pair_revoke` tool takes `force`.
  - CLI: `agentproto pair revoke <fp|name> --force` and `agentproto pair purge --revoked [<fp|name>]`.

### Patch Changes

- 4d43dd6: Pairing recovery no longer loses its live secret after a few failed attempts.

  - `recoverPairing` writes the announced next secret ahead only once the broker socket is open (new `beforeHello` hook on `openChannel`), so attempts that cannot reach the rendezvous (DNS, reset, 429) no longer push older secrets out of the record. The pending list keeps up to 16 secrets instead of 2: with 2, a daemon that rotated on an attempt whose reply was lost became unrecoverable after two more retries, and the device had to pair again by QR.
  - The pair page's service worker backs off between recovery attempts (1 min doubling to 15 min, reset on success; an explicit retry skips the wait) and gives a slow daemon more time to answer the recovery handshake.
  - The daemon's standing rendezvous loops jitter their reconnect backoff, so a broker or network blip no longer makes every pairing re-dial in lockstep and trip the broker's per-IP rate limit.

## 0.5.1

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [19030aa]
- Updated dependencies [0223ee2]
- Updated dependencies [e84f1d2]
  - @agentproto/acp@0.17.0
  - @agentproto/secrets@2.3.1

## 0.5.0

### Minor Changes

- 84d8f26: Let a browser that lost its pairing key reattach to its daemon without a new QR. At first contact the client registers a random recovery secret (kept in a cookie and a separate IndexedDB store by the pair page) inside the sealed hello; the daemon stores only its rendezvous route and a hash of its proof, never the secret. When the credential is gone, the client presents the secret through the existing handshake on a recovery route, and the daemon rotates the pairing in one step: new pair root (the old key stops working), renewed secret (single-use), constant-time check, a failure ceiling, an expiry extended by every authenticated reconnect, and a `pairing_revoked` answer for a revoked device. Pairings made without a secret behave exactly as before. The hello also carries an optional `navigator.storage.persisted()` report, which the daemon logs on a `[pairing] handshake ok <code> persisted=yes|no|unknown` line.

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [84d8f26]
- Updated dependencies [d4fc593]
  - @agentproto/secrets@2.3.0
  - @agentproto/acp@0.16.3

## 0.4.4

### Patch Changes

- Updated dependencies [3b1890d]
  - @agentproto/acp@0.16.2
  - @agentproto/secrets@2.2.4

## 0.4.3

### Patch Changes

- Updated dependencies [325c582]
  - @agentproto/acp@0.16.1
  - @agentproto/secrets@2.2.3

## 0.4.2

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

- Updated dependencies [2727165]
- Updated dependencies [5b792bc]
- Updated dependencies [89258dd]
  - @agentproto/acp@0.16.0
  - @agentproto/secrets@2.2.2

## 0.4.1

### Patch Changes

- bb22cd4: A pairing loop whose park times out with no peer (an offline client, an offer nobody accepts, or a revoked pairing's tombstone whose client never returns) no longer logs `[pairing] handshake for <key> failed: handshake timed out` on every cycle. The 60 s log gate could not absorb it because one park cycle is 110 s plus 30 s of backoff, so every cycle of every loop logged a line: six tombstones produced about 37k lines in five days on one daemon. Loop timing and tombstones are unchanged; a peer that hangs up mid-handshake or sends a bad hello is still logged, gated and naming the step.
- 7e86016: One public-base resolver (`resolvePublicBase`) so app pages and their links no longer point at 127.0.0.1 behind a tunnel or the rendezvous. Order: `AGENTPROTO_PUBLIC_HTTP_ORIGIN` (a path prefix is now accepted), a daemon-signed `x-agentproto-public-base` header, `X-Forwarded-Host`/`X-Forwarded-Proto`, a non-loopback `Host`, loopback. An `X-Forwarded-Host` with no `X-Forwarded-Proto` now defaults to https for a DNS name (http for localhost, `*.local`, IP literals and single-label hosts), instead of http. The signed header is HMAC-keyed per process, so a client-sent copy is ignored. Pairing channels inject it with the pair page's `<fp>.<domain>/d/<fp>` base (`PairingChannelContext.daemonFingerprint`, `buildDaemonTunnelServerOptions({ publicBase })`), and link-guard now forwards `x-forwarded-proto` plus a signed base for a public Host while stripping client copies. `/mcp` builds panel html per request against that base (`mcpServerFactory` gains a ninth `requestBaseUrl` argument, `injectMcpAppBridge(html, baseUrl?)`, `makeInstalledAppUiApps(..., baseUrl?)`), and the terminal panel derives its WebSocket base from it.
  - @agentproto/secrets@2.2.1
  - @agentproto/acp@0.15.0

## 0.4.0

### Minor Changes

- 98ec20f: Require operator confirmation before a new pairing is usable

### Patch Changes

- Updated dependencies [ae6751d]
- Updated dependencies [c710e7e]
- Updated dependencies [aa778c3]
  - @agentproto/acp@0.15.0

## 0.3.0

### Minor Changes

- 42d1366: Bound the daemon's usage-rollup transcript reads and log the heap by owner. `collectSessionSnapshots` (behind `usage_rollup` and `GET /usage/rollup`) read every agent-cli transcript at once, each as one string with every line parsed: one rollup over 480 MB of transcripts took the daemon's heap from about 200 MB to 0.9-1.2 GB. `readUsageSnapshots` now streams the file and parses only lines that mention `usage_snapshot`, the collector reads at most 8 transcripts at a time, and a `profileRef` rollup filters on the descriptor before reading anything (peak 260-275 MB on the same rollup). The daemon also logs a `[heap]` line every 5 minutes (`AGENTPROTO_HEAP_LOG_INTERVAL_MS`, `0` turns it off) with heapUsed, rss, the heap right after the last major GC, live handles by type, and the sizes of its long-lived structures (sessions, policies, workflow runs, the events index cache, hosts, pairing). The same report is served by the operator-only `GET /debug/heap`, and `POST /debug/heap-snapshot` writes a heap snapshot under `~/.agentproto/heap-snapshots/`, refusing with 507 when free memory (capped by a cgroup v2 limit) is below heapUsed plus 256 MB (the write blocks the event loop); once the daemon has a bearer token, that route requires it. `HostRegistry` and `PairingRegistry` gain an optional `memoryStats()`.

### Patch Changes

- Updated dependencies [6effe4d]
  - @agentproto/acp@0.14.0

## 0.2.12

### Patch Changes

- 03d7c58: Close sockets after failed handshakes, drop stale abort listeners, and fail ready() promptly on a pre-hello tunnel error or close
- 03d7c58: Close sandboxed transports after failed handshakes, remove stale abort listeners on settle, and make `tunnelClient.ready()` fail promptly on a pre-hello tunnel error or transport close instead of waiting out the hello timeout.
- Updated dependencies [0e0fd10]
- Updated dependencies [03d7c58]
- Updated dependencies [dd134f4]
- Updated dependencies [dd134f4]
- Updated dependencies [03d7c58]
  - @agentproto/acp@0.13.0

## 0.2.11

### Patch Changes

- Updated dependencies [d3dd524]
- Updated dependencies [5ab8114]
- Updated dependencies [5ab8114]
  - @agentproto/acp@0.12.0
  - @agentproto/secrets@2.2.0

## 0.2.10

### Patch Changes

- Updated dependencies [305199d]
- Updated dependencies [305199d]
  - @agentproto/acp@0.11.3

## 0.2.9

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/acp@0.11.2
  - @agentproto/secrets@2.1.1

## 0.2.8

### Patch Changes

- 179ea46: Rate-limit the pairing channel up/closed reconnect-flap logs, so a flapping
  sandbox-join channel no longer floods the daemon log with two lines per cycle.
- Updated dependencies [bb711b8]
- Updated dependencies [a21b38b]
- Updated dependencies [bb711b8]
  - @agentproto/secrets@2.1.0
  - @agentproto/acp@0.11.1

## 0.2.7

### Patch Changes

- Updated dependencies [24f1cf5]
- Updated dependencies [c1e3dfd]
  - @agentproto/secrets@2.0.2
  - @agentproto/acp@0.11.0

## 0.2.6

### Patch Changes

- @agentproto/secrets@2.0.1
- @agentproto/acp@0.10.0

## 0.2.5

### Patch Changes

- Updated dependencies [fdaaf7d]
- Updated dependencies [fdaaf7d]
  - @agentproto/secrets@2.0.0
  - @agentproto/acp@0.10.0

## 0.2.4

### Patch Changes

- 0dd095d: Fix daemon crash when a rendezvous/tunnel/terminal-input WebSocket dial is aborted or times out while still connecting: keep a permanent `error` listener on the socket and use `terminate()` for a CONNECTING socket, so the late "closed before the connection was established" error becomes a normal dial failure instead of an unhandled `error` event that crashes the process.
- Updated dependencies [38b5538]
- Updated dependencies [5787677]
  - @agentproto/secrets@1.3.0
  - @agentproto/acp@0.10.0

## 0.2.3

### Patch Changes

- Updated dependencies [3959962]
  - @agentproto/acp@0.10.0

## 0.2.2

### Patch Changes

- 11c1e09: Controller→host-session prompt path + E2E channel flap diagnostics (BOOTSTRAP P4)

  - `runtime`: `device_prompt` MCP tool + `POST /devices/:id/sessions/:sessionId/prompt` —
    write a turn to a session on a registered HOST device (the write counterpart of
    `device_sessions`), forwarded over the host's E2E channel with `agent_prompt`'s
    queueing rules (fire-and-forget default, FIFO behind an in-flight turn,
    `interrupt`/`force`; `wait` blocks until the turn drains). The host side serves
    `POST /device-prompt/:sessionId`, self-proxying onto its own
    `POST /sessions/:id/prompt`, gated by the same two gates as `/device-spawn/*`
    (host-scoped pairing + `features.deviceSpawnAllow` — a plain remote-control
    pairing never gets it). CLI: `agentproto devices prompt <fp|name> --session <id>
--prompt <text> [--wait]`.
  - `runtime`: post-handshake E2E diagnostics in `HostRegistry.connectToHost` —
    each failed attempt logs the host name/fingerprint, attempt number, and the step
    it died at; a host that closes AFTER completing the Noise handshake now fails
    immediately with the remote close reason instead of masking it behind a 10s
    tunnel-hello timeout (the step the observed flaps break at), and the re-pair
    hint now also fires on a hello timeout.
  - `pairing-host`: the daemon's pairing accept-loop no longer swallows handshake
    failures silently — the gated log names the step (`transport closed during
handshake: <reason>` vs a hello timeout), and the channel-closed log carries the
    remote close reason.
  - `acp`: `daemonHandshakeOverSink` takes an optional `log` hook that surfaces the
    remote's POST-REPLY close reason — the exact step the observed E2E flaps break
    at (Noise OK, reply sent, controller hangs up). Wired into the pairing accept
    loop (gated, labelled with the loop key) and the join-token accept loop; the
    reason was previously captured at this layer and discarded.

- Updated dependencies [11c1e09]
  - @agentproto/acp@0.9.2

## 0.2.1

### Patch Changes

- @agentproto/secrets@1.2.1
- @agentproto/acp@0.9.1

## 0.2.0

### Minor Changes

- a68d1d6: Publish the browser stack packages that consumer apps depend on. Camofox, Chrome and Chromium browser providers, the browser session/profile model, the BrowserDriver, and the embedded pairing-host library are now published to npm under their existing public versions; adapter-browser, browser-process, driver, secrets and workflow-runtime carry forward their current versions so dependent bumps resolve.

### Patch Changes

- Updated dependencies [a68d1d6]
  - @agentproto/secrets@1.2.0
  - @agentproto/acp@0.9.1

## 0.1.0

### Minor Changes

- f058a9b: Extract the host-side pairing registry into a new `@agentproto/pairing-host` package so a non-daemon host can embed AIP-59 pairing without depending on the runtime. The package also ships a default `dialRendezvous`, `serveLoopbackHttp` (forward a paired channel to a local HTTP app with injected headers and an optional path allow-list), and an optional local-device credential (`mintLocalDevice` / `verifyDeviceBearer`, revocable like any pairing, stored as an optional `localDevices` field in `pairings.json`). `@agentproto/runtime` re-exports the registry unchanged and `@agentproto/cli` imports `dialRendezvous` from the package; daemon behaviour is identical.

### Patch Changes

- c86b801: Fix local-device bearer verification: compare the presented base64url MAC string in constant time instead of the decoded buffer. The trailing bits of a 32-byte HMAC are dropped by base64url decoding, so a bearer with a flipped final character decoded to the same buffer and was accepted as valid.
  - @agentproto/acp@0.9.1
  - @agentproto/secrets@1.1.1
