# @agentproto/pair-client

## 1.7.0

### Minor Changes

- 0cbff8c: Give a pairing handshake timeout its own error code, `handshake_timeout`, distinct from a rendezvous dial failure (`offline`), while keeping the connection state `offline` and retrying with backoff.

  The pair-page status screen now counts consecutive handshake-timeout attempts. After three it says the computer may be off or may no longer know this pairing, and offers "Pair again" and "Forget this computer" next to "Retry now". A successful connection resets the count, retries keep backing off, and forgetting one daemon's pairing removes only that daemon's credential in this browser after a confirmation step.

### Patch Changes

- 9ef9da3: Require an auth token when starting the daemon on a non-loopback bind address, and raise the minimum `ws` dependency to `^8.23.4`. Box and Daytona sandboxes created by an earlier version have no daemon token, so reconnecting to them is now refused: recreate them (nothing is deleted automatically).
- Updated dependencies [7e04f12]
- Updated dependencies [329aa6a]
- Updated dependencies [af618fc]
- Updated dependencies [820f261]
- Updated dependencies [4e6578a]
  - @agentproto/acp@0.19.0
  - @agentproto/secrets@2.7.1

## 1.6.0

### Minor Changes

- 6d6c4ec: Pairing dial diagnostics and parked-loop visibility: `errMsg` now describes `AggregateError` and empty-message errors (name, code, syscall, `address:port`, and joined child error codes) instead of logging an empty line; the host's rendezvous WebSocket dial applies a connect/handshake timeout and logs timeouts as a distinct failure; a standing dial that succeeds after a failure streak logs the recovery; and the pairing registry exposes the number of loops currently parked at the broker (separate from `online`) in its heap stats, reconnect log, `reconnect()` result, and `agentproto pair reconnect` output (`--json` includes `parked`).

### Patch Changes

- Updated dependencies [02533bd]
- Updated dependencies [52a1d43]
- Updated dependencies [86a79f0]
  - @agentproto/secrets@2.7.0
  - @agentproto/acp@0.18.2

## 1.5.5

### Patch Changes

- Updated dependencies [fae136d]
- Updated dependencies [16ee026]
  - @agentproto/acp@0.18.1
  - @agentproto/secrets@2.6.4

## 1.5.4

### Patch Changes

- @agentproto/secrets@2.6.3
- @agentproto/acp@0.18.0

## 1.5.3

### Patch Changes

- 8b7dca0: Sync stale documentation with the latest release (pairing keepalive behavior), plus README and config-schema doc updates.
- Updated dependencies [42217df]
- Updated dependencies [19d11ce]
- Updated dependencies [a86d48d]
- Updated dependencies [20706e9]
- Updated dependencies [8c3fd6d]
- Updated dependencies [0ed85a7]
- Updated dependencies [1ede049]
  - @agentproto/acp@0.18.0
  - @agentproto/secrets@2.6.2

## 1.5.2

### Patch Changes

- cac330d: Count any frame from the daemon as proof the pairing channel is alive, not only a pong. The pong shares one FIFO with response bodies, so on a slow link a multi-MB page in flight held it back past the 10 s deadline: the client dropped the channel mid-transfer and reconnected, and the next attempt did the same. A ping with no frame of any kind for `pongTimeoutMs` still drops the channel.
- aa12bb3: Compress large text responses (a multi-MB single-file UI) with gzip across the pairing tunnel. The daemon advertises `httpResponseGzip` in its hello; a client that supports it opts in per request, and the daemon re-compresses a buffered text body of 32 KiB or more when that saves at least 10 %. The client inflates it transparently. Older daemons and clients keep the uncompressed path. A phone on a mobile link now receives about a quarter of the bytes before the page can start.
- Updated dependencies [aa12bb3]
- Updated dependencies [eee4912]
  - @agentproto/acp@0.17.5
  - @agentproto/secrets@2.6.1

## 1.5.1

### Patch Changes

- Updated dependencies [53436a9]
  - @agentproto/acp@0.17.4

## 1.5.0

### Minor Changes

- 5afa66e: Say why a pairing channel ended. The WebSocket adapter now reports the close code and reason (or the local reason, such as a keepalive timeout or a decrypt failure) instead of a bare `transport.closed`. The pairing client keeps a small local journal of how its channels ended (close code and reason, keepalive, decrypt error, page lifecycle events, a channel left open by a page or worker that died) and seals it into its next hello. The daemon writes each entry to its log as `[pairing] client-close-reason …`. Diagnostic only; older clients and daemons ignore it.

### Patch Changes

- cb3b290: The pairing client no longer redials every few hundred milliseconds when a channel dies right after the greeting: the reconnect backoff only resets once a channel has stayed up for 10 s. The daemon's "channel closed" log line now also reports how long the channel lived.
- Updated dependencies [5afa66e]
  - @agentproto/secrets@2.6.0
  - @agentproto/acp@0.17.3

## 1.4.5

### Patch Changes

- 9b14e0b: `@agentproto/provider-kit` exports a typed `loadModule(spec, guard)` and a single `openSqlite()` for `node:sqlite`, replacing the per-adapter copies. The shared `WebSocketLike` now accepts the `ws` library and browser sockets directly, so callers no longer cast.

  Type note: the `WebSocketLike` exported by `@agentproto/acp/tunnel` no longer declares `removeEventListener` (the adapter never called it), so a value typed as that interface can no longer call it.

- Updated dependencies [386d931]
- Updated dependencies [9b14e0b]
  - @agentproto/acp@0.17.2
  - @agentproto/secrets@2.5.1

## 1.4.4

### Patch Changes

- Updated dependencies [63a5f77]
- Updated dependencies [ba7ad47]
  - @agentproto/secrets@2.5.0
  - @agentproto/acp@0.17.1

## 1.4.3

### Patch Changes

- Updated dependencies [4615d68]
- Updated dependencies [56b04d6]
  - @agentproto/secrets@2.4.0
  - @agentproto/acp@0.17.1

## 1.4.2

### Patch Changes

- Updated dependencies [b56dc35]
  - @agentproto/acp@0.17.1
  - @agentproto/secrets@2.3.2

## 1.4.1

### Patch Changes

- 4d43dd6: Pairing recovery no longer loses its live secret after a few failed attempts.

  - `recoverPairing` writes the announced next secret ahead only once the broker socket is open (new `beforeHello` hook on `openChannel`), so attempts that cannot reach the rendezvous (DNS, reset, 429) no longer push older secrets out of the record. The pending list keeps up to 16 secrets instead of 2: with 2, a daemon that rotated on an attempt whose reply was lost became unrecoverable after two more retries, and the device had to pair again by QR.
  - The pair page's service worker backs off between recovery attempts (1 min doubling to 15 min, reset on success; an explicit retry skips the wait) and gives a slow daemon more time to answer the recovery handshake.
  - The daemon's standing rendezvous loops jitter their reconnect backoff, so a broker or network blip no longer makes every pairing re-dial in lockstep and trip the broker's per-IP rate limit.

## 1.4.0

### Minor Changes

- b70c2e4: Persist a pending pairing so the pair page can resume after a reload

  Add `PendingPairingRecord` and a `PendingPairingStore` (memory and a dedicated
  IndexedDB database, separate from the credential store). The credential built
  from the offer handshake can now be stored before the operator confirms it, so
  a reload, a discarded tab or a killed webview no longer strands a half-made
  pairing. This grants no access: the daemon still refuses every request on a
  pending pairing (`pairing_pending`) until it is confirmed, and the record is
  promoted to a real credential only once a reconnect channel has opened.

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [19030aa]
- Updated dependencies [0223ee2]
- Updated dependencies [e84f1d2]
  - @agentproto/acp@0.17.0
  - @agentproto/secrets@2.3.1

## 1.3.0

### Minor Changes

- 84d8f26: Let a browser that lost its pairing key reattach to its daemon without a new QR. At first contact the client registers a random recovery secret (kept in a cookie and a separate IndexedDB store by the pair page) inside the sealed hello; the daemon stores only its rendezvous route and a hash of its proof, never the secret. When the credential is gone, the client presents the secret through the existing handshake on a recovery route, and the daemon rotates the pairing in one step: new pair root (the old key stops working), renewed secret (single-use), constant-time check, a failure ceiling, an expiry extended by every authenticated reconnect, and a `pairing_revoked` answer for a revoked device. Pairings made without a secret behave exactly as before. The hello also carries an optional `navigator.storage.persisted()` report, which the daemon logs on a `[pairing] handshake ok <code> persisted=yes|no|unknown` line.

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [84d8f26]
- Updated dependencies [d4fc593]
  - @agentproto/secrets@2.3.0
  - @agentproto/acp@0.16.3

## 1.2.4

### Patch Changes

- Updated dependencies [3b1890d]
  - @agentproto/acp@0.16.2
  - @agentproto/secrets@2.2.4

## 1.2.3

### Patch Changes

- Updated dependencies [325c582]
  - @agentproto/acp@0.16.1
  - @agentproto/secrets@2.2.3

## 1.2.2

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

## 1.2.1

### Patch Changes

- @agentproto/secrets@2.2.1
- @agentproto/acp@0.15.0

## 1.2.0

### Minor Changes

- 98ec20f: Require operator confirmation before a new pairing is usable

### Patch Changes

- Updated dependencies [ae6751d]
- Updated dependencies [c710e7e]
- Updated dependencies [aa778c3]
  - @agentproto/acp@0.15.0

## 1.1.2

### Patch Changes

- Updated dependencies [6effe4d]
  - @agentproto/acp@0.14.0

## 1.1.1

### Patch Changes

- Updated dependencies [0e0fd10]
- Updated dependencies [03d7c58]
- Updated dependencies [dd134f4]
- Updated dependencies [dd134f4]
- Updated dependencies [03d7c58]
  - @agentproto/acp@0.13.0

## 1.1.0

### Minor Changes

- dfb1aef: Rename `@agentproto/pair-client` to the AIP-70 name `@agentproto/pairing`, with a `@agentproto/pair-client` shim that re-exports it unchanged. `@agentproto/pairing-host` keeps its name.

### Patch Changes

- Updated dependencies [d3dd524]
- Updated dependencies [5ab8114]
- Updated dependencies [5ab8114]
  - @agentproto/acp@0.12.0
  - @agentproto/secrets@2.2.0

## 1.0.5

### Patch Changes

- Updated dependencies [305199d]
- Updated dependencies [305199d]
  - @agentproto/acp@0.11.3

## 1.0.4

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/acp@0.11.2
  - @agentproto/secrets@2.1.1

## 1.0.3

### Patch Changes

- Updated dependencies [bb711b8]
- Updated dependencies [a21b38b]
- Updated dependencies [bb711b8]
  - @agentproto/secrets@2.1.0
  - @agentproto/acp@0.11.1

## 1.0.2

### Patch Changes

- Updated dependencies [24f1cf5]
- Updated dependencies [c1e3dfd]
  - @agentproto/secrets@2.0.2
  - @agentproto/acp@0.11.0

## 1.0.1

### Patch Changes

- @agentproto/secrets@2.0.1
- @agentproto/acp@0.10.0

## 1.0.0

### Major Changes

- fdaaf7d: Remove every link to the retired cli.agentproto.sh host. The `PAIR_WEB_URL` export is removed from secrets and pair-client (breaking). The daemon no longer trusts the cli.agentproto.sh origin by default, and `remote_enable` only returns a `phoneUrl` when `@agentik/session-chat` is installed. The session-story panel's full-panel link now opens the daemon's live-session panel.

### Minor Changes

- fdaaf7d: Remove every link to the retired cli.agentproto.sh host. `PAIR_WEB_URL` (the opt-in shared pair page on that host) is no longer exported; the default per-daemon pair page is unchanged, and a self-hosted shared page still works through `pairing.pairPage` / `--pair-page`. The daemon no longer trusts the `https://cli.agentproto.sh` origin by default. `remote_enable` only returns a `phoneUrl` when the `@agentik/session-chat` app is installed (there is no hosted panel fallback anymore; pair a phone through rendezvous with `agentproto pair offer --qr`). The session-story panel's "panneau complet" link now opens the daemon's own live-session panel for that session, and is hidden when the panel is not served by the daemon.

### Patch Changes

- Updated dependencies [fdaaf7d]
- Updated dependencies [fdaaf7d]
  - @agentproto/secrets@2.0.0
  - @agentproto/acp@0.10.0

## 0.2.7

### Patch Changes

- Updated dependencies [38b5538]
- Updated dependencies [5787677]
  - @agentproto/secrets@1.3.0
  - @agentproto/acp@0.10.0

## 0.2.6

### Patch Changes

- Updated dependencies [3959962]
  - @agentproto/acp@0.10.0

## 0.2.5

### Patch Changes

- Updated dependencies [11c1e09]
  - @agentproto/acp@0.9.2

## 0.2.4

### Patch Changes

- @agentproto/secrets@1.2.1
- @agentproto/acp@0.9.1

## 0.2.3

### Patch Changes

- Updated dependencies [a68d1d6]
  - @agentproto/secrets@1.2.0
  - @agentproto/acp@0.9.1

## 0.2.2

### Patch Changes

- 461df5e: Package-metadata refresh accompanying the vendored-specs resync (PR #1554): homepage URLs and keyword tags renumbered to the ratified AIP numbers (app-kit/apps → AIP-53, mastra → AIP-52, define-doctype → AIP-56, wallet → AIP-49), a stale agentik.net homepage corrected (redaction), new keyword tags (pair-client → AIP-59, runtime → AIP-46/AIP-58), and test/doc-comment updates replacing the retired sandbox AIP-61 placeholder with a 9999 fixture number (product, ref), plus bundled SKILL.md renumbering (skill-pack-agentproto) and a routine doc comment aligned with the now-upstream `targetAgent` variant. No runtime behavior changes.
  - @agentproto/acp@0.9.1
  - @agentproto/secrets@1.1.1

## 0.2.1

### Patch Changes

- Updated dependencies [332aebf]
  - @agentproto/secrets@1.1.0
  - @agentproto/acp@0.9.0

## 0.2.0

### Minor Changes

- 5f0f9d1: Add web-fragment pair offers, browser pair-client tunnel, and pairing revocation signalling
- ef9f57e: Widen the daemon identity fingerprint from 64 to 128 bits and default `pairing.pairPage` to the new per-daemon `{fingerprint}.agentproto.cloud` pair page (`DEFAULT_PAIR_PAGE`); offer URLs now require the 32-hex fingerprint id.

### Patch Changes

- Updated dependencies [65777ee]
- Updated dependencies [8c74864]
- Updated dependencies [dc87d79]
- Updated dependencies [7d825ff]
- Updated dependencies [535779b]
- Updated dependencies [476b1ca]
- Updated dependencies [f70d919]
- Updated dependencies [5f0f9d1]
- Updated dependencies [ef9f57e]
  - @agentproto/acp@0.9.0
  - @agentproto/secrets@1.0.0
