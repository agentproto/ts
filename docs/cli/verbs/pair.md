# `agentproto pair`

```text
agentproto pair offer  [--ttl 10m] [--rendezvous <wss://…>] [--no-qr | --qr | --url [--pair-page <url|template>]] [--json] [--host]
agentproto pair accept "<offer-url>" [--name <label>]
agentproto pair ls     [--json] [--client]
agentproto pair pending [--json]
agentproto pair confirm <code|fingerprint>
agentproto pair decline <code|fingerprint>
agentproto pair revoke <fingerprint|name> [--force]
agentproto pair purge  --revoked [<fingerprint|name>]
agentproto pair reconnect [--json]
agentproto pair exec   <fingerprint|name> -- <verb> [args…]
```

End-to-end-encrypted pairing between a **client** (this CLI) and a **daemon**
(`agentproto serve`), over an untrusted [rendezvous broker](./rendezvous.md).
The broker splices two sockets and relays ciphertext byte-for-byte — it never
sees plaintext and cannot forge frames. See
[concepts/pairing.md](../concepts/pairing.md) for the crypto and threat model.

The bootstrap secret is a single **offer URL** (optionally a QR code): it
carries the daemon's public keys (so a malicious broker can't MITM) and a
short-lived, single-use secret (so strangers can't pair). The secret never goes
on the wire: both sides derive from it a route the broker sees and a separate
auth token that travels only inside the encrypted hello, so the broker can't
pair either.

## `offer` — daemon side

Mint a one-time offer and start listening on the rendezvous. Run on the machine
with the daemon (round-trips the daemon's `POST /pairings/offer` route, so a
daemon must be reachable — see [sessions.md](./sessions.md#discovery) for how
the daemon is discovered).

Works with no config: when neither `--rendezvous` nor `pairing.rendezvous` is
set, the offer routes through the **hosted broker**
`wss://rdv.agentproto.sh/v1`. The broker only ever relays ciphertext — the
route token (opaque, non-authenticating), peer IPs, ciphertext sizes, and
timing, never your traffic (see
[concepts/pairing.md](../concepts/pairing.md#threat-model)). `pair offer` names
the broker it used and flags the hosted default, so a daemon never relays
through it silently.

```bash
agentproto pair offer
```

```text
Pairing offer (daemon a1b2c3d4e5f607189c3e5d7f1a2b4c6d) — expires 2026-07-13T19:20:00.000Z

  agentproto://pair?v=2&rv=…&id=a1b2c3d4e5f607189c3e5d7f1a2b4c6d&pk=…&sk=…&s=…&exp=…

  █▀▀▀▀▀█ ▀▀ █ █▀▀▀▀▀█        (QR of the URL — omit with --no-qr)
  …

On the other machine:
  agentproto pair accept "agentproto://pair?v=2&…"

The daemon is now relaying through wss://rdv.agentproto.sh/v1
  (hosted default — the broker sees only ciphertext, never your traffic.
   Self-host with `agentproto rendezvous serve` and set pairing.rendezvous,
   or pass --rendezvous, to route elsewhere.)
This window can close.
When the client connects, run `agentproto pair pending` to see its
short code, compare it with the code on the client's screen, then run
`agentproto pair confirm <code>` (or `agentproto pair decline <code>`).
```

- `--ttl` accepts `10m`, `30s`, `2h`, or a bare number of minutes (default 10m).
- `--rendezvous` overrides `pairing.rendezvous` (and the hosted default) for
  this offer.
- `--no-qr` prints the URL only (also the fallback when the optional
  `qrcode-terminal` renderer isn't installed).
- `--qr` pairs a **phone browser** instead of another CLI: it prints, and draws
  as the QR, the web pair page with the offer in its fragment. By default
  that page is the daemon's own origin,
  `https://<fingerprint>.agentproto.cloud/pair#v=2&rv=…&id=…&pk=…&sk=…&s=…&exp=…`
  (the query string of the `agentproto://` URL, verbatim, after the `#`). A URL fragment
  is never sent to a server, so the page's host never sees the token. The page
  runs the same handshake in the browser (`@agentproto/pairing`) and shows
  the daemon's name and fingerprint to confirm. The `agentproto://` URL is still
  printed for `pair accept`, and either form is accepted by both clients.
- `--url` prints the same web pair page link as `--qr`, with no QR at all, for
  a desktop browser that cannot scan one. It keeps the `agentproto://` CLI link
  out of the main output (it is for another CLI, not a browser) and prints the
  confirmation and pending instructions instead. `--url --json` returns the
  same JSON as `--qr --json`. `--qr`, `--url` and `--no-qr` are mutually
  exclusive. `--url` cannot be combined with `--host`: a HOST-scoped offer is
  accepted by `agentproto devices add` (or `pair accept`) on another machine,
  which needs the `agentproto://` link that `--url` omits.
- `--pair-page <url|template>` (with `--qr` or `--url`) picks the pair page for
  this offer. It overrides `pairing.pairPage` in config, and the default is
  `https://{fp}.agentproto.cloud/pair`. It accepts two forms:
  - A **template** with `{fp}` in the **hostname**, filled with the daemon's
    identity fingerprint (lowercase hex), e.g. a self-hosted page:

    ```bash
    agentproto pair offer --qr --pair-page 'https://{fp}.pair.example.com/pair'
    # → https://a1b2c3d4e5f607189c3e5d7f1a2b4c6d.pair.example.com/pair#v=2&…
    ```

    That gives each daemon its own browser origin, like the default (see
    [concepts/pairing.md](../concepts/pairing.md#the-phone-pair-page-one-origin-per-daemon)).
  - A **plain URL**, used as is, e.g. a local `http://localhost:3000/pair`.
    Every daemon paired through it shares one origin.
- `--host` mints a **HOST-scoped** offer: the accepting side may register
  this daemon as a driveable device with
  [`agentproto devices add`](./devices.md#add). Either offer scope supports
  remote session listing and startup with `pair accept` and `pair exec`. A
  `--host` offer accepted with `devices add` serves both `devices` and
  `pair exec`, so one offer is enough; use `pair accept` for plain remote
  control. The underlying wire capability is
  identical either way — `--host` is a consent/registration gate, not a new
  technical restriction. See
  [concepts/pairing.md](../concepts/pairing.md#offer-scope-reverse-pairing)
  for what it does and doesn't change.
    `{fp}` anywhere else (path, query, port, userinfo) is rejected, as is any
    other `{…}`. The page setting is checked before the offer is minted.
- `--json` emits `{ url, fingerprint, rendezvous, rendezvousIsHostedDefault,
  expiresAt }` for scripting, plus `webUrl` (the resolved pair-page link) with
  `--qr` or `--url`.

```bash
agentproto pair offer --qr
```

```text
Pairing offer (daemon a1b2c3d4e5f607189c3e5d7f1a2b4c6d) — expires 2026-07-13T19:20:00.000Z

  agentproto://pair?v=2&rv=…&id=a1b2c3d4e5f607189c3e5d7f1a2b4c6d&pk=…&sk=…&s=…&exp=…

Scan with a phone (opens the pair page in the browser):

  https://a1b2c3d4e5f607189c3e5d7f1a2b4c6d.agentproto.cloud/pair#v=2&rv=…&id=a1b2c3d4e5f607189c3e5d7f1a2b4c6d&pk=…&sk=…&s=…&exp=…

  █▀▀▀▀▀█ ▀▀ █ █▀▀▀▀▀█        (QR of the pair-page link)
  …

No camera? Run `agentproto pair offer --url` for a link to open in any browser.

Confirm the page shows daemon a1b2c3d4e5f607189c3e5d7f1a2b4c6d before you accept.
When the client connects, run `agentproto pair pending` to see its
short code, compare it with the code on the client's screen, then run
`agentproto pair confirm <code>` (or `agentproto pair decline <code>`).
```

**Routing precedence:** `--rendezvous` → `pairing.rendezvous` in config → the
hosted default. To point elsewhere, self-host the broker
([`rendezvous serve`](./rendezvous.md)) and set `pairing.rendezvous`. To disable
the default entirely — so the daemon never reaches the hosted broker unless an
endpoint is named — set `pairing.rendezvous: ""` in config; `pair offer` then
requires an explicit `--rendezvous`.

The daemon dials the broker outbound and parks until the client arrives, then
runs the `pair/v2` handshake. The completed handshake is **held pending** until
you confirm it (see [`pending` / `confirm` / `decline`](#pending--confirm--decline--daemon-side)):
it drives nothing, is not listed by `pair ls`, and is never written to
`~/.agentproto/pairings.json` until `pair confirm` promotes it (mode `0600`).
A pending pairing expires with the offer TTL if you never decide.

## `accept` — client side

Parse and validate an offer URL, dial the broker, run the client handshake,
verify the daemon's transcript signature against the key in the URL, confirm the
derived fingerprint matches the URL's `id`, and persist the pairing to
`~/.agentproto/pair-credentials.json` (mode `0600`).

```bash
agentproto pair accept "agentproto://pair?v=2&…" --name my-laptop
```

```text
✓ Paired with daemon a1b2c3d4e5f607189c3e5d7f1a2b4c6d
  name:       my-laptop
  rendezvous: wss://rendezvous.example/v1

Confirm this fingerprint matches what the daemon showed at `pair offer`.
Run a verb over the pairing with:
  agentproto pair exec my-laptop -- sessions list
```

(That last line is premature until the daemon operator runs
[`pair confirm`](#pending--confirm--decline--daemon-side) — see below.)

`--name` labels the pairing locally (also sent as the client name the daemon
records); it defaults to `<user>@<host>`. **Confirm the fingerprint** against
what the daemon printed — that is the human check that defeats a swapped QR.

The daemon side is **not** finished yet: until the operator runs
[`pair confirm`](#pending--confirm--decline--daemon-side) on the daemon, the
pairing is pending — it drives nothing, so `pair exec` and a phone's Control
Center wait. Compare the short code the client shows with `pair pending` on
the daemon, then confirm (or decline) it.

## `pending` / `confirm` / `decline` — daemon side

A completed handshake is held in memory only, pending operator confirmation
(AIP-59 §3.7). Confirming takes the owner's proof: run it in a terminal on the
daemon's machine, not in an agent session or a terminal the daemon opened, or
confirm from a device that is already paired. Nothing is persisted, listed, or served until you confirm; an
unconfirmed pending pairing is dropped when the offer TTL passes or the
daemon restarts.

```bash
agentproto pair pending            # list pending handshakes (code, name, fingerprint, expiry)
agentproto pair pending --json
agentproto pair confirm <code|fingerprint>
agentproto pair decline <code|fingerprint>
```

`pending` prints a short **code** per row. Compare it with the code on the
client's screen (the phone pair page shows the same code under "waiting for
confirmation"), then `confirm` promotes the pairing into
`pairings.json` and starts serving it, or `decline` drops it without saving.
Both take the short code or the full fingerprint — never the client-supplied
name, and a code that matches more than one pending pairing is refused as
ambiguous. The `pair offer` output ends with the same instructions once the
client connects.

## `ls` — both sides

List pairings. When a daemon is reachable it lists the daemon's pairings (via
`GET /pairings`); otherwise it lists this machine's client-side pairings from
`pair-credentials.json`.

```bash
agentproto pair ls
agentproto pair ls --json
```

Pairings made under the retired `pair/v1` protocol are listed with
`[legacy: re-pair]` (`"legacy": true` in `--json`). They can't connect: re-pair
with `pair offer` / `pair accept`, then `pair revoke` the legacy entry (see
[concepts/pairing.md](../concepts/pairing.md#protocol-v2-and-re-pairing)).

Use `pair ls --client` on the accepting machine to show its client pairings
and their confirmation codes, including when a local daemon is running.

## `revoke` — both sides

A pairing has two halves, one on each machine, and each is removed where it
lives.

**On the machine that offered** (the daemon side): drop a pairing by fingerprint
or name so its client can no longer reconnect. A live channel for it is closed.
This is the revoke that cuts off access.

**On the machine that accepted** (the client side): `revoke` removes only that
machine's half, the `pair accept` record and any `devices add` host entry, then
exits `0` and says the other machine still lists the pairing. To finish, run on
the machine that offered:

```bash
agentproto pair ls                          # find the entry for the accepting machine
agentproto pair revoke <name|fingerprint>
```

The name there can differ from the name used on the accepting machine. With no
daemon reachable, only the `pair accept` record is removed (and a note says so);
a `devices add` host entry then needs `agentproto devices revoke` once the daemon
is running.

For 14 days after the revoke, the daemon keeps parking on the pairing's route
tokens. A client that proves that day's **auth** token in its sealed hello
completes the handshake, which proves to it that this is the real daemon. It
then gets one encrypted `pairing_revoked` frame, and the channel closes; it is
never served. So a revoked browser client stops with `this device was unpaired
from <daemon>; scan a new pairing QR` instead of retrying as if the daemon were
offline. The broker can't forge that signal, since it travels inside the E2E
channel. The broker can't trigger it either: it knows the routes, but a route is
never accepted as proof. For that window the daemon keeps only the route and
auth tokens, never the pair root. A revoked legacy (`pair/v1`) pairing gets no
such window: its client can only be told to re-pair.

```bash
agentproto pair revoke my-laptop
```

The tombstone costs two standing rendezvous connections per revoked pairing
(three with a recovery registration) for those 14 days. To skip it, pass
`--force`: the pairing is forgotten at once, nothing keeps parking on its
routes, and its client just sees the daemon as unreachable. `--force` on an
already revoked pairing deletes its tombstone.

```bash
agentproto pair revoke my-laptop --force
```

## `purge --revoked` — daemon side

Delete tombstones now, closing their rendezvous connections: every one, or
only the one named (fingerprint or name). Prints the purged fingerprints
(`--json` for `{ "purged": [...] }`).

```bash
agentproto pair purge --revoked
agentproto pair purge --revoked old-phone
```

## `reconnect` — daemon side

Re-dial the standing rendezvous connections of every pairing (and tombstone)
that has no live channel, without restarting the daemon. Use it when a client
stays stuck on "Connecting" after a restart or a network change. Pairings that
are online are left alone; offline ones briefly drop and re-create their broker
registration, so expect a short blip even if their socket was healthy. Prints
the count re-dialed and how many loops are parked at the broker once the dials
settle (`--json` for `{ "ok": true, "restarted": n, "skippedOnline": m, "parked": k }`).

```bash
agentproto pair reconnect
```

## `exec` — client routing

Run `sessions list` or `sessions start` against a paired daemon over the E2E
channel. Other commands are rejected before connecting.

The target is a pairing made with `pair accept`, or else a host registered with
[`devices add`](./devices.md#add) (by fingerprint or name). Hosts are read from
`hosts.json`; nothing is copied into `pair-credentials.json`, and `pair ls
--client` doesn't list them (`devices list` does).

```bash
agentproto pair exec my-laptop -- sessions list
agentproto pair exec my-laptop -- sessions start claude-code
```

By default, the daemon chooses the workspace. An explicit `--cwd` is sent
as supplied so the daemon can interpret it on its own platform.

`exec` reconnects the pairing on the current epoch route, proving that epoch's
sealed auth token (falling back to the previous epoch to bridge clock skew). A
legacy (`pair/v1`) pairing is refused up front with the re-pair instruction.
It then stands up a throwaway
loopback HTTP bridge that forwards every request over the pairing, and spawns
`agentproto <verb>` with `AGENTPROTO_DAEMON_URL` pointed at the bridge — so the
child discovers and drives the paired daemon.

## Files

| Path | Side | Contents |
| --- | --- | --- |
| `~/.agentproto/identity.json` | daemon | daemon X25519 + Ed25519 keys (`0600`, created lazily on first `offer`) |
| `~/.agentproto/pairings.json` | daemon | persisted client pairings, plus `revoked` tombstones (routing tokens only) for the post-revoke window (`0600`) |
| `~/.agentproto/pair-credentials.json` | client | pinned daemon keys + `pairRoot` per pairing (`0600`) |

Config keys (`~/.agentproto/config.json`): `pairing.rendezvous`,
`pairing.autoconnect` — see [config-schema.md](../reference/config-schema.md).

## See also

- [rendezvous.md](./rendezvous.md) — self-host the broker.
- [concepts/pairing.md](../concepts/pairing.md) — crypto, handshake, threat model.
- [serve.md](./serve.md) — the daemon side.
