/**
 * Host-side pairing registry (design: DESIGN §3/§4, PLAN deliverable 2). Lives
 * in `@agentproto/pairing-host` so any AIP-59 host — the agentproto daemon is
 * one, a standalone app is another — can embed it; `@agentproto/runtime`
 * re-exports it unchanged.
 *
 * Owns everything a host needs to be *paired with* over an untrusted
 * rendezvous:
 *
 *   - **Offer store** — in-memory, single-use, expiry-checked one-time offer
 *     secrets minted by `pair offer`. A daemon restart voids outstanding offers
 *     (acceptable + documented). The daemon parks on the offer's ROUTE token and
 *     the handshake's `verifyAuthToken` predicate checks the sealed AUTH token,
 *     SPENDING the offer on the first successful handshake (a wrong token spends
 *     nothing).
 *   - **Pairings store** — `~/.agentproto/pairings.json` (0600, atomic write),
 *     one record per paired client: `{clientPub, name, fingerprint, createdAt,
 *     lastSeen, pairRoot, rendezvousUrl}`. `pairRoot` is the long-term shared
 *     secret (`derivePairRoot`) from which reconnect routing tokens derive.
 *   - **Rendezvous connections** — for a fresh offer, and for every persisted
 *     pairing on boot (autoconnect), the daemon dials the rendezvous *outbound*
 *     (`side=daemon&t=<route>`), runs `daemonHandshakeOverSink` with the P1
 *     crypto, and — on success — serves the spliced, E2E-wrapped channel exactly
 *     like `serve --connect` serves a tunnel host. The serving path itself is
 *     injected (`serve`) so this module stays free of pty/adapter concerns and
 *     the CLI can reuse its `createTunnelServer` config verbatim.
 *   - **Reconnect epochs** — a persisted pairing's standing connection parks on
 *     the pairing-derived route `HKDF(pairRoot, "rv-route"‖epoch)`, rotated per
 *     UTC day. The daemon parks on BOTH the current and previous
 *     epoch tokens so a client whose clock straddles midnight still finds it;
 *     reconnect-with-backoff keeps the standing connection alive.
 *   - **Revocation** — removing a pairing drops its rendezvous connections, so
 *     it can no longer be served. For a grace period (`revokedGraceMs`, default
 *     14 days) the daemon keeps a *tombstone*: it still parks on the pairing's
 *     epoch ROUTES, completes the (daemon-signed) handshake only for a hello
 *     carrying that epoch's AUTH token, and answers with a single E2E-encrypted
 *     `error{code:"pairing_revoked"}` frame before closing — never serving the
 *     channel. That is what lets a client tell "unpaired" from "daemon
 *     offline" (which both otherwise look like a park timeout at the broker)
 *     and stop retrying. The signal is authenticated like every tunnel frame:
 *     it arrives inside the AEAD channel of a handshake whose transcript the
 *     client verified against the pinned daemon key, so the broker can't forge
 *     it; and the broker, which knows the routes, can't elicit it either (no
 *     auth token). A tombstone keeps only the per-epoch route + auth tokens for
 *     its window — the pair root is dropped at revoke.
 *
 * ## Reconnect authentication (why no stable client key)
 *
 * The handshake carries only a client *ephemeral* key (regenerated per
 * handshake) — there is no persistent client identity key. So a reconnect
 * authenticates the client by **possession of the epoch AUTH token**
 * `HKDF(pairRoot, "rv-auth"‖epoch)`, which derives from `pairRoot` — a secret
 * only the paired client and daemon share (it fell out of the original ECDH).
 * The daemon parks on the pairing's epoch ROUTE, and on that connection the
 * `verifyAuthToken` predicate accepts a hello whose sealed auth equals the same
 * epoch's auth token (constant-time). The route and auth are separate one-way
 * HKDF outputs: the broker sees every route and can't compute an auth from it.
 * (pair/v1 used ONE value for both, so a broker could replay a logged route as
 * the proof and be served.) The stored `fingerprint` (of the first handshake's
 * ephemeral key) is a stable display/revocation handle, not an auth input.
 *
 * ## Recovery (a browser that lost its key)
 *
 * A browser can lose its pair root (a webview that does not keep storage, a
 * Chrome eviction) while the daemon still holds the pairing. The reconnect proof
 * is derived from that root, so the device could only re-pair by QR. To avoid
 * that, a client may register, at first contact, a RECOVERY secret it keeps
 * redundantly (cookie + IndexedDB). The daemon stores only
 * `{route, verifier = sha256(auth), expiresAt, failures}` on the pairing: the
 * route is the public rendezvous meeting point the secret derives, `auth` is
 * the proof (sealed in the hello, never stored). A standing loop parks on that
 * route. A hello whose auth hashes to the verifier proves possession of the
 * secret (the device fingerprint alone is not a secret and proves nothing); the
 * daemon then ROTATES the pairing: the new session's pair root replaces the old
 * (its epoch loops are restarted, so the old key stops working) and the
 * client's next recovery registration replaces the verifier (the secret is
 * single-use). Comparison is constant-time, wrong proofs count toward a
 * ceiling (`recoveryMaxFailures`, reset by any authenticated session) that only throttles further wrong proofs — the route is public to the broker, so wrong proofs must never lock the owner out, the
 * registration expires (`recoveryTtlMs`, extended by every authenticated
 * reconnect), and a revoked pairing's tombstone answers the same route with
 * `pairing_revoked`. A pairing without a registration behaves exactly as before.
 *
 * ## Legacy (pair/v1) pairings
 *
 * A v1 `pairings.json` is loaded with every record flagged `legacy`: listed and
 * revocable, never served. The daemon still parks on a legacy pairing's routes
 * (the epoch route is unchanged from v1) so that pairing's not-yet-upgraded
 * client reaches it and is told to re-pair — see `respondToLegacyHandshake` —
 * rather than timing out. v1 records are not upgraded in place: v1 let the
 * broker pair as a client, so any v1 record may be the broker's own.
 */

/*
 * ## Local devices (optional host feature)
 *
 * A loopback client (an MCP host on the same machine) has no use for a
 * rendezvous round-trip, yet should still be "a paired device": listed,
 * named, revocable. `mintLocalDevice({name})` creates one without a handshake:
 *   - a record `{fingerprint, name, createdAt, secret}` (32 random bytes of
 *     per-device `secret`) is appended to the OPTIONAL `localDevices` array of
 *     `pairings.json` (still `v: 2`, still 0600; files without the key load
 *     unchanged, and an older host that rewrites the file simply drops it,
 *     which fails closed: those devices stop verifying).
 *   - the bearer is `apd1.<fingerprint>.<HMAC-SHA256(secret, "…|fingerprint")>`
 *     (base64url). It is never stored or logged; the host re-derives it.
 *   - `verifyDeviceBearer(b)` looks the record up by fingerprint, compares the
 *     MAC in constant time, and returns `{fingerprint, name}` or null. It stats
 *     `pairings.json` on every call and reloads `localDevices` when the file
 *     changed, so a `revoke` by another process (a CLI) takes effect on the
 *     very next verify; nothing is cached past a revoke.
 *   - local devices show in `list()` (flagged `local: true`, with empty
 *     `clientPub`/`pairRoot`/`rendezvousUrl`; the secret is never returned),
 *     `revoke()` and `rename()` work by fingerprint or name, no tombstone, no
 *     rendezvous loop.
 */

import { randomBytes, createHmac, timingSafeEqual } from "node:crypto"
import { mkdir, readFile, writeFile, chmod, rename, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, basename } from "node:path"
import {
  daemonHandshakeOverSink,
  E2eError,
  encodeData,
  type ErrorFrame,
  type FrameSink,
  type E2eFrameSink,
} from "@agentproto/acp/tunnel"
import {
  decodePairingHello,
  encodePairingMessage,
  respondToHandshake,
  respondToLegacyHandshake,
  derivePairRoot,
  deriveEpochTokens,
  deriveOfferTokens,
  currentEpoch,
  encodeOfferUrl,
  HOSTED_RENDEZVOUS_URL,
  OFFER_VERSION,
  PAIRING_PROTOCOL_OUTDATED_MESSAGE,
  PairingError,
  recoveryVerifier,
  type PairingRecovery,
  type PersistedState,
  type RouteAuthTokens,
} from "@agentproto/secrets/pairing"
import {
  identityFingerprint,
  type DaemonIdentity,
} from "@agentproto/secrets/identity"
import { createReconnectLogGate } from "./reconnect-log-gate.js"
import { RendezvousDialTimeoutError } from "./dial.js"
import {
  deriveLocalBearer,
  isLocalDeviceRecord,
  newLocalDevice,
  parseLocalBearer,
  verifyLocalBearer,
  type LocalDeviceRecord,
} from "./local-device.js"

/** `pairings.json` format. v2 = pairings made under pair/v2 (route/auth
 *  split). A v1 file still loads, every record flagged `legacy`. */
export const PAIRINGS_VERSION = 2 as const
const LEGACY_PAIRINGS_VERSION = 1

/** One persisted pairing. Written verbatim to `pairings.json`. */
export interface PairingRecord {
  /** The client ephemeral public key from the FIRST handshake (a snapshot —
   *  reconnects use fresh ephemerals; this is not an auth input). */
  clientPub: string
  /** Human-facing label the client chose on `pair accept`. */
  name: string
  /** `identityFingerprint(clientPub)` from the first handshake — the stable
   *  display + revocation handle. */
  fingerprint: string
  /** ISO-8601 first-pair timestamp. */
  createdAt: string
  /** ISO-8601 of the most recent successful (re)connect. */
  lastSeen: string
  /** Long-term shared secret (base64), from which epoch routing tokens derive. */
  pairRoot: string
  /** Rendezvous endpoint to reconnect through. */
  rendezvousUrl: string
  /** Set on a pairing made under the retired pair/v1 protocol: listed and
   *  revocable, never served — its client is told to re-pair. */
  legacy?: true
  /** Set when this pairing was made under an offer minted with
   *  `agentproto pair offer --host` (PR-C) — i.e. the offering daemon's own
   *  intent, recorded server-side at handshake time from the OfferEntry it
   *  itself created, never from the (unauthenticated) `scope` param a client
   *  presented in the offer URL. Absent for an ordinary remote-control
   *  pairing. Purely informational here — it does not change how this
   *  pairing is served. */
  scope?: "host"
  /** Stored host policy. Validate persisted values at the decision point. */
  hostGrant?: import("./host-grant.js").HostGrant
  /** Keeps managed policy closed when a grant is cleared. */
  hostGrantManaged?: true
  /** Recovery registration (see "Recovery"). Absent for a pairing made by a
   *  client that predates it; never returned by `list()`. */
  recovery?: PairingRecoveryState
  /** Set on a record returned by `list()` for a local device (see "Local
   *  devices"): it has no rendezvous, `clientPub`/`pairRoot`/`rendezvousUrl`
   *  are empty strings. Never written to the `pairings` array of the file. */
  local?: true
}

/** Persisted recovery state of one pairing. */
export interface PairingRecoveryState {
  /** Public rendezvous route the recovery secret derives. */
  route: string
  /** `sha256(auth)` (base64url) of the recovery secret's auth token. */
  verifier: string
  /** ISO-8601 end of validity; extended by every authenticated reconnect. */
  expiresAt: string
  /** Wrong proofs since the last authenticated session. */
  failures: number
}

/** A revoked pairing still answered with `pairing_revoked` until `expiresAt`
 *  (see "Revocation" above). Persisted in `pairings.json` under `revoked`. */
export interface RevokedPairingRecord {
  /** The revoked pairing's fingerprint. */
  fingerprint: string
  /** Its client label. */
  name: string
  /** Rendezvous endpoint its client reconnects through. */
  rendezvousUrl: string
  /** ISO-8601 revocation time. */
  revokedAt: string
  /** ISO-8601 end of the grace window; the tombstone is dropped after it. */
  expiresAt: string
  /** The epoch route (parked on) + auth (verified) tokens covering the window
   *  (previous epoch at revoke time through the epoch of `expiresAt`) —
   *  derived from the pair root at revoke time so the root itself need not be
   *  kept. */
  routes: ({ epoch: number } & RouteAuthTokens)[]
  /** The pairing's recovery route + verifier at revoke time, so a device that
   *  tries to recover is told `pairing_revoked` rather than left to time out. */
  recovery?: { route: string; verifier: string }
}

/** A pairing whose first-contact handshake succeeded but which the operator
 *  has not confirmed yet. Held in memory only: never written to
 *  `pairings.json`, never listed by `list()`, never autoconnected, and gated
 *  so it can drive nothing until `confirmPending` promotes it. */
export interface PendingPairing {
  /** The full client pairing fingerprint (also the confirm handle). */
  id: string
  fingerprint: string
  /** Short human-comparable prefix of `fingerprint`, shown on both screens. */
  code: string
  name: string
  createdAt: string
  /** The offer's expiry: after this the pending pairing is dropped. */
  expiresAt: string
  rendezvousUrl: string
  scope?: "host"
}

/** The short code shown to the operator and the phone for one pairing. */
export function pairingCode(fingerprint: string): string {
  return fingerprint.slice(0, 8)
}

/** Result of confirming or declining a pending pairing. Confirmation and
 *  decline take only the short code or the full fingerprint; a client-chosen
 *  name is never a handle. `ambiguous` means a code matched more than one
 *  pending pairing, and nothing was changed. */
export type PendingDecisionResult =
  | { ok: true }
  | { ok: false; reason: "not_found" | "ambiguous"; message: string }

interface PairingsFile {
  v: typeof PAIRINGS_VERSION | typeof LEGACY_PAIRINGS_VERSION
  pairings: PairingRecord[]
  /** Tombstones of revoked pairings (absent in files written before them;
   *  ignored by daemons that predate them). */
  revoked?: RevokedPairingRecord[]
  /** Local-device credentials (see "Local devices"). Optional: absent in files
   *  written before them. */
  localDevices?: LocalDeviceRecord[]
}

/** The tunnel `error` code a revoked pairing's client receives. */
export const PAIRING_REVOKED_CODE = "pairing_revoked" as const

function revokedFrame(): ErrorFrame {
  return {
    t: "error",
    code: PAIRING_REVOKED_CODE,
    message: "this device was unpaired from the daemon (agentproto pair revoke); pair again with a new offer",
  }
}

/** Mode of a served channel — first-contact offer vs. an established reconnect. */
export type PairingChannelMode = "offer" | "reconnect"

/** Context handed to the injected `serve` when a channel comes up. */
export interface PairingChannelContext {
  mode: PairingChannelMode
  /** Stable pairing fingerprint (present for reconnect; for an offer it's the
   *  freshly-derived one). */
  fingerprint: string
  /** Client label. */
  name: string
  /** This pairing's OWN recorded scope (mirrors `PairingRecord.scope`) —
   *  `"host"` when the offer that produced it was minted with
   *  `agentproto pair offer --host`, absent for an ordinary remote-control
   *  pairing. Present on BOTH the offer and every reconnect context, so
   *  `serve` can gate scope-restricted routes (e.g. device-inference
   *  proxying) the same way on first contact and on every later reconnect. */
  scope?: "host"
  /** True while this is a first-contact channel whose pairing is still
   *  pending: the daemon sends `hello` (so the phone can show the code), but
   *  every request is refused until `confirmPending` opens the gate. */
  pending?: boolean
  /** The DAEMON's own identity fingerprint (not the client's `fingerprint`
   *  above). The pair page serves a paired daemon under
   *  `https://<this>.<pair domain>/d/<this>/`, so `serve` needs it to tell the
   *  gateway its public base. Set by the registry on every served channel. */
  daemonFingerprint?: string
}

/** Handle to a live served channel — the registry closes it on teardown. */
export interface PairingChannelHandle {
  close(): Promise<void>
}

export interface CreatedOffer {
  /** The one-time offer secret (base64url) — the URL's `s`. Never on the wire:
   *  the broker only ever sees its derived route. */
  secret: string
  /** Offer expiry, unix seconds. */
  exp: number
  /** The full `agentproto://pair?…` offer URL. */
  url: string
  /** The daemon's identity fingerprint (shown to the human at accept time). */
  fingerprint: string
  /** The rendezvous the offer routes through. */
  rendezvousUrl: string
  /** True when `rendezvousUrl` is the hosted default — i.e. neither an explicit
   *  `--rendezvous` nor a configured `pairing.rendezvous` applied, so the offer
   *  falls back to `HOSTED_RENDEZVOUS_URL`. Surfaced so `pair offer` can flag,
   *  never silently, that the daemon is relaying through our infrastructure. */
  rendezvousIsHostedDefault: boolean
  /** Echoes `CreateOfferInput.scope`. `"host"` when minted with `--host`;
   *  absent for a plain offer. */
  scope?: "host"
}

export interface CreateOfferInput {
  /** Time-to-live in ms. Default 10 minutes. */
  ttlMs?: number
  /** Rendezvous URL override; falls back to the configured default. */
  rendezvousUrl?: string
  /** Mint a HOST-scoped offer (PR-C): the accepting side may register this
   *  daemon as a driveable host (`devices add`), not just remote-control it.
   *  Recorded on the resulting `OfferEntry`/`PairingRecord` server-side — this
   *  is the authoritative record of what was granted, independent of the
   *  `scope` param an accepting client's offer URL happens to carry. */
  scope?: "host"
}

export interface PairingRegistryDeps {
  /** Lazily load (create on first use) the daemon identity. Kept lazy so a
   *  daemon that never pairs never writes an identity file. */
  loadIdentity: () => Promise<DaemonIdentity>
  /** Path to `pairings.json`. Defaults to `~/.agentproto/pairings.json`. */
  pairingsPath?: string
  /** Configured rendezvous URL (from `config.pairing.rendezvous`). Three states:
   *  - `undefined` (key absent) → `createOffer` falls back to the hosted default
   *    (`HOSTED_RENDEZVOUS_URL`).
   *  - a non-empty URL → that endpoint is the default for offers.
   *  - `""` (explicitly empty) → an explicit opt-out: no default applies, so an
   *    offer without `--rendezvous` fails closed. Wire it through verbatim (do
   *    not coerce `""` to `undefined`) or the opt-out silently reverts to the
   *    hosted default. */
  defaultRendezvousUrl?: string
  /** Dial a rendezvous WS and adapt it to a FrameSink. Injected by the CLI
   *  (uses `ws` + `wrapWebSocket`). Rejects if the dial fails. The `signal`
   *  aborts on registry shutdown. */
  dial: (wsUrl: string, signal: AbortSignal) => Promise<FrameSink>
  /** Serve the E2E-wrapped channel (the CLI builds `createTunnelServer` over
   *  it with the same config `serve --connect` uses). */
  serve: (sink: E2eFrameSink, ctx: PairingChannelContext) => PairingChannelHandle
  /** Enable host-grant persistence. Off by default. */
  manageHostGrants?: boolean
  /** Injectable clock (ms). Defaults to Date.now. */
  now?: () => number
  /** Maps a fingerprint to the short code shown on both screens. Defaults to
   *  `pairingCode` (the first 8 hex chars). A host may override it for a
   *  different display convention; confirmation always accepts the full
   *  fingerprint too. */
  codeForFingerprint?: (fingerprint: string) => string
  /** Diagnostic log sink. */
  log?: (line: string) => void
  /** Reconnect backoff floor / ceiling (ms). Defaults 1s / 30s. */
  reconnectMinMs?: number
  reconnectMaxMs?: number
  /** How long a parked daemon socket waits for a client hello before recycling
   *  the connection. Kept just under the broker's park timeout. Default 110s. */
  handshakeTimeoutMs?: number
  /** How long a revoked pairing is still answered with `pairing_revoked` (see
   *  "Revocation" above). Default 14 days; `0` disables tombstones, so a
   *  revoked client just stops finding the daemon. */
  revokedGraceMs?: number
  /** How long a recovery registration stays valid after it was made or last
   *  extended by an authenticated reconnect. Default 30 days. */
  recoveryTtlMs?: number
  /** Wrong recovery proofs counted (and logged) before further ones are
   *  throttled. A correct proof is never refused for it. Default 5. */
  recoveryMaxFailures?: number
}

export interface PairingRegistry {
  /** Mint a one-time offer + start dialing the rendezvous for it. */
  createOffer(input?: CreateOfferInput): Promise<CreatedOffer>
  /** All persisted pairings (copies). Loads `pairings.json` on first call.
   *  Pending pairings are deliberately excluded; see `listPending`. */
  list(): Promise<PairingRecord[]>
  /** Pairings waiting for operator confirmation (copies), oldest first. */
  listPending(): Promise<PendingPairing[]>
  /** Promote a pending pairing into `pairings.json` and start serving it.
   *  Accepts only the short code or the full fingerprint, never the client
   *  name. An ambiguous code promotes nothing. */
  confirmPending(codeOrFingerprint: string): Promise<PendingDecisionResult>
  /** Drop a pending pairing. Accepts only the short code or the full
   *  fingerprint, never the client name. An ambiguous code drops nothing. */
  declinePending(codeOrFingerprint: string): Promise<PendingDecisionResult>
  /** Rename a pairing by fingerprint or name (cosmetic only — no effect on
   *  auth or routing). Returns false when nothing matched; throws on an
   *  empty `newName`. */
  rename(idOrName: string, newName: string): Promise<boolean>
  /** Drop a pairing by fingerprint or name; stops its rendezvous connections.
   *  Returns false when nothing matched. By default a tombstone keeps
   *  answering the client with `pairing_revoked` for `revokedGraceMs`; with
   *  `{ force: true }` no tombstone is kept (and an existing one matching
   *  `idOrName` is purged, see `purgeRevoked`). */
  revoke(idOrName: string, opts?: RevokeOptions): Promise<boolean>
  /** Drop tombstones of revoked pairings right away: the one matching
   *  `idOrName` (fingerprint or name), or every one when omitted. Their
   *  rendezvous connections close immediately; a client that comes back just
   *  sees the daemon as unreachable. Returns the purged fingerprints. Optional
   *  so test doubles need not implement it. */
  purgeRevoked?(idOrName?: string): Promise<string[]>
  /** Is a channel (offer or reconnect) currently served for this fingerprint? */
  isOnline(fingerprint: string): boolean
  /** Entry counts of the registry's in-memory state (pairings, tombstones,
   *  offers, rendezvous loops — total and currently parked at the broker —
   *  served channels), for the daemon's `[heap]` log line. Cheap, no I/O.
   *  Optional so test doubles need not implement it. */
  memoryStats?(): Record<string, number>
  /** Start standing reconnect connections for every persisted pairing. Call
   *  after the gateway is up (so the injected `serve` can reach it). */
  startAutoconnect(): Promise<void>
  /** Re-dial the standing connections of every pairing (and tombstone) that
   *  has no live channel: drops loops parked on a half-dead socket or a ghost
   *  route at the broker and starts fresh ones, without restarting the daemon.
   *  Every offline pairing is re-dialed, even one whose parked socket is
   *  healthy (it briefly loses its broker registration). Pairings currently
   *  online are left untouched. Optional so test doubles
   *  need not implement it. */
  reconnect?(): Promise<{ restarted: number; skippedOnline: number; parked: number }>
  /** Tear down every offer + reconnect connection and served channel. */
  shutdown(): Promise<void>
}

/** Options of `PairingRegistry.revoke`. */
export interface RevokeOptions {
  /** Skip the tombstone: the pairing is forgotten at once and nothing keeps
   *  parking on its routes. Its client is no longer told `pairing_revoked`. */
  force?: boolean
}

/** What `mintLocalDevice` hands back. `bearer` is shown ONCE to the caller
 *  (write it to the client's config); the host never logs or stores it. */
export interface LocalDeviceCredential {
  bearer: string
  fingerprint: string
  name: string
  createdAt: string
}

/** The registry `createPairingRegistry` returns: the daemon-facing
 *  `PairingRegistry` plus the optional local-device credential. */
export interface PairingHostRegistry extends PairingRegistry {
  /** Read the current record for a served host channel. Missing records and
   * unreadable stores reject the read. */
  readHostGrant(fingerprint: string): Promise<unknown>
  /** Mint a paired-device record for a loopback client and return its bearer.
   *  Visible in `list()`, revocable with `revoke()`. Throws on an empty name. */
  mintLocalDevice(input: { name: string }): Promise<LocalDeviceCredential>
  /** Constant-time check of a device bearer. `null` for anything unknown,
   *  malformed or revoked; a revoke is honoured on the very next call. */
  verifyDeviceBearer(bearer: string): Promise<{ fingerprint: string; name: string } | null>
}

const DEFAULT_TTL_MS = 10 * 60_000
const DEFAULT_RECONNECT_MIN_MS = 1_000
const DEFAULT_RECONNECT_MAX_MS = 30_000
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 110_000
const DEFAULT_REVOKED_GRACE_MS = 14 * 86_400_000
const DEFAULT_RECOVERY_TTL_MS = 30 * 86_400_000
const DEFAULT_RECOVERY_MAX_FAILURES = 5
const RECOVERY_THROTTLE_MS = 1_000

function defaultPairingsPath(): string {
  return join(homedir(), ".agentproto", "pairings.json")
}

/**
 * Read-only snapshot of `pairings.json` for callers that just want the
 * persisted records — no `dial`/`serve`/`loadIdentity` deps, no rendezvous
 * connections started (e.g. `agentproto doctor`'s devices check). Mirrors
 * `ensureLoaded`'s parse + v1-legacy flagging; never throws — a missing or
 * malformed file just yields `[]`.
 */
export async function readPairingsSnapshot(path?: string): Promise<PairingRecord[]> {
  try {
    const raw = await readFile(path ?? defaultPairingsPath(), "utf8")
    const parsed: unknown = JSON.parse(raw)
    if (!isPairingsFile(parsed)) return []
    const fromV1 = parsed.v === LEGACY_PAIRINGS_VERSION
    return parsed.pairings.map(rec => (fromV1 ? { ...rec, legacy: true } : rec))
  } catch {
    return []
  }
}

function b64url(bytes: Buffer): string {
  return bytes.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

/** Constant-time string compare (HMAC-blind so length never leaks). Mirrors the
 *  rendezvous/relay `timing-safe` pattern; inlined so runtime gains no dep. */
function constantTimeEqual(a: string, b: string): boolean {
  const key = randomBytes(32)
  const da = createHmac("sha256", key).update(a, "utf8").digest()
  const db = createHmac("sha256", key).update(b, "utf8").digest()
  return timingSafeEqual(da, db)
}

interface OfferEntry {
  /** Broker route derived from the offer secret (the map key). */
  route: string
  /** Auth token derived from the offer secret; the sealed hello must carry it. */
  auth: string
  exp: number // unix seconds
  spent: boolean
  rendezvousUrl: string
  /** This daemon's own recorded intent for the offer it minted (PR-C) — set
   *  by `createOffer`'s caller, never by anything a client's hello claims
   *  (the hello has no scope field). Written onto the resulting
   *  `PairingRecord` on success. */
  scope?: "host"
}

/** Re-pair notice sent (E2E, inside a completed v1 channel) to a pair/v1
 *  client. A v1 client drops tunnel-level `error` frames and only surfaces a
 *  `hello` whose `version` it doesn't speak — as "Tunnel daemon speaks
 *  <version>; client speaks …" — so the notice rides in that field too. */
const OUTDATED_HELLO_VERSION = `pair/v2 required — ${PAIRING_PROTOCOL_OUTDATED_MESSAGE}`

/** One managed rendezvous connection loop (offer or a single epoch). */
interface ConnectionLoop {
  abort: AbortController
  /** Resolves when the loop has fully stopped. */
  done: Promise<void>
  /** Resolves once the loop's first dial attempt has settled — parked at the
   *  broker, refused on arrival, failed, or ended before dialing. */
  firstDial: Promise<void>
}

export function createPairingRegistry(deps: PairingRegistryDeps): PairingHostRegistry {
  const pairingsPath = deps.pairingsPath ?? defaultPairingsPath()
  const now = deps.now ?? Date.now
  const log = deps.log ?? (() => {})
  const reconnectMinMs = deps.reconnectMinMs ?? DEFAULT_RECONNECT_MIN_MS
  const reconnectMaxMs = deps.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS
  const handshakeTimeoutMs = deps.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS
  const revokedGraceMs = deps.revokedGraceMs ?? DEFAULT_REVOKED_GRACE_MS
  const codeForFingerprint = deps.codeForFingerprint ?? pairingCode
  const recoveryTtlMs = deps.recoveryTtlMs ?? DEFAULT_RECOVERY_TTL_MS
  const recoveryMaxFailures = deps.recoveryMaxFailures ?? DEFAULT_RECOVERY_MAX_FAILURES
  const manageHostGrants = deps.manageHostGrants === true

  // Rate-limit dial-failure logging per loop key. A revoked/offline peer's
  // standing reconnect re-dials forever; without this a single dead pairing
  // buries daemon.log (it was ~85% of one 2.9MB log). First failure logs at
  // once, then at most one line per window carrying the suppressed count;
  // a successful dial resets the key. Backoff/timing is unchanged.
  const dialFailureGate = createReconnectLogGate({ now })
  // A connect/handshake timeout is a distinct failure (the network reached the
  // broker host but the WS upgrade never completed), with its own rate-limit
  // key so it still logs promptly when it follows ordinary dial errors.
  const dialTimeoutGate = createReconnectLogGate({ now })

  // Rate-limit handshake-failure logging per loop key, same rationale as
  // `dialFailureGate`: a flap (peer closing mid-handshake, in bursts during an
  // E2E channel outage) re-dials on backoff forever, and an un-gated line per
  // attempt buries daemon.log. Unlike a dial failure, a HANDSHAKE failure
  // means the peer was actually reached — the step it died at (pre-hello
  // transport close vs. hello timeout vs. rejected token) is the diagnostic,
  // so the gated line names it via the error message itself.
  const handshakeFailureGate = createReconnectLogGate({ now })

  // Same gate shape for the POST-reply close reason surfaced by
  // `daemonHandshakeOverSink`'s log hook — the step the observed flaps break
  // at (Noise OK, reply sent, remote hangs up before/around the first
  // forwarded exchange).
  const handshakeCloseGate = createReconnectLogGate({ now })

  // Same gate shape for the channel up/closed PAIR. The observed E2E flap is a
  // reconnect loop that pairs, the remote hangs up, and it re-pairs on backoff
  // — each cycle logging two lines (up + closed). Ungated that is the loudest
  // line source in a fapping sandbox-join run; this logs the first cycle
  // immediately, then at most one line per window per direction (suffix reads
  // "flap(s) suppressed"), while a non-reconnect (offer) channel always logs.
  const channelFlapGate = createReconnectLogGate({ now, noun: "flap" })

  /** fingerprint → record. Source of truth in memory; disk is the mirror. */
  const pairings = new Map<string, PairingRecord>()
  /** With host grants managed: the records as last read from or written to
   *  disk. Tells a record removed or changed by another process from one this
   *  registry has not written yet. */
  let onDisk = new Map<string, PairingRecord>()
  /** With host grants managed: fingerprints that have had a grant. */
  const managedHosts = new Set<string>()
  /** fingerprint → count of channels currently served (offer or reconnect).
   *  Never persisted — a fresh boot starts with nothing online until a
   *  reconnect loop pairs. */
  const onlineCounts = new Map<string, number>()
  /** fingerprint → tombstone of a revoked pairing (see "Revocation"). */
  const revoked = new Map<string, RevokedPairingRecord>()
  /** route → offer. */
  const offers = new Map<string, OfferEntry>()
  /** Loops keyed for lifecycle: `offer:<route>` and `pair:<fp>:<slot>`. Keys
   *  reach the log, so they carry the (public) route, never a secret. */
  const loops = new Map<string, ConnectionLoop>()
  /** Loop keys currently parked at the broker, dialed and waiting for a
   *  client hello (not yet serving a channel). */
  const parkedLoopKeys = new Set<string>()
  /** Live served channels, so shutdown/revoke can close them. */
  const channels = new Set<PairingChannelHandle>()
  /** fingerprint -> a handshake-complete pairing awaiting operator confirm.
   *  Memory only, by design: a restart forgets it. */
  const pending = new Map<string, PendingEntry>()

  interface PendingGate {
    /** Set by `confirmPending`; while false, inbound request frames are
     *  refused so a pending pairing can drive nothing. */
    open: boolean
    /** The live first-contact channel, once it is served. */
    live: E2eFrameSink | null
  }

  interface PendingEntry {
    record: PendingPairing
    clientPub: string
    pairRoot: string
    recovery?: PairingRecovery
    expMs: number
    gate: PendingGate
  }

  /** Refuse every request on a pending channel while its gate is closed. The
   *  hello still flows out (the phone needs it to render the daemon name), so
   *  only inbound frames are filtered. */
  function gatePendingSink(inner: E2eFrameSink, gate: PendingGate): E2eFrameSink {
    const refusal = encodeData(
      new TextEncoder().encode(
        JSON.stringify({
          error: "pairing_pending",
          message: "confirm this pairing on the daemon first (agentproto pair confirm <code>)",
        }),
      ),
    )
    return {
      get isOpen() {
        return inner.isOpen
      },
      get sentCount() {
        return inner.sentCount
      },
      get recvCount() {
        return inner.recvCount
      },
      send(frame) {
        inner.send(frame)
      },
      close(reason) {
        inner.close(reason)
      },
      onFrame(handler) {
        return inner.onFrame(frame => {
          if (gate.open) {
            handler(frame)
            return
          }
          if (!frame || typeof frame !== "object" || typeof frame.t !== "string") return
          if (frame.t === "http_request" && typeof frame.reqId === "string") {
            inner.send({
              t: "http_response",
              reqId: frame.reqId,
              status: 403,
              headers: { "content-type": "application/json" },
              body: refusal,
            })
          }
          // Everything else (malformed frames, spawn, pty, ws_open) is dropped while pending.
        })
      },
      onClose(handler) {
        return inner.onClose(handler)
      },
    }
  }

  /** Match a pending pairing by full fingerprint or short code only. The
   *  client chooses `name`, so it must never be a confirmation handle. A code
   *  that matches more than one pending pairing is ambiguous. */
  function findPending(
    codeOrFingerprint: string,
  ): { entry: PendingEntry } | { error: "not_found" | "ambiguous" } {
    const direct = pending.get(codeOrFingerprint)
    if (direct) return { entry: direct }
    const byCode = [...pending.values()].filter(
      entry => entry.record.code === codeOrFingerprint,
    )
    if (byCode.length === 0) return { error: "not_found" }
    if (byCode.length > 1) return { error: "ambiguous" }
    return { entry: byCode[0]! }
  }

  function pendingDecisionMessage(
    reason: "not_found" | "ambiguous",
    target: string,
  ): string {
    return reason === "ambiguous"
      ? `short code "${target}" matches more than one pending pairing; ` +
          "ambiguous, use the full fingerprint"
      : `no pending pairing matched "${target}"`
  }

  /** Drop pending pairings whose offer TTL has passed. Called on every
   *  pending-facing access; a parked pending channel is closed too. */
  function sweepExpiredPending(): void {
    for (const [fingerprint, entry] of [...pending.entries()]) {
      if (entry.expMs > now()) continue
      pending.delete(fingerprint)
      entry.gate.open = false
      try {
        entry.gate.live?.close("pairing offer expired")
      } catch {
        /* already closing */
      }
      log(`[pairing] pending ${fingerprint} expired`)
    }
  }

  /** fingerprint → local-device record (with its secret). */
  const localDevices = new Map<string, LocalDeviceRecord>()
  /** Identity (mtime/size/inode) of `pairings.json` as last read or written by
   *  this registry; a mismatch means another process changed it. */
  let fileSig = ""

  let shuttingDown = false

  async function sigOfFile(): Promise<string | null> {
    try {
      const st = await stat(pairingsPath)
      return `${st.mtimeMs}:${st.size}:${st.ino}`
    } catch (err) {
      if (isEnoent(err)) return null
      throw err
    }
  }

  function replaceLocalDevices(records: unknown): void {
    localDevices.clear()
    if (!Array.isArray(records)) return
    for (const rec of records) if (isLocalDeviceRecord(rec)) localDevices.set(rec.fingerprint, rec)
  }

  /** Re-read `localDevices` if another process rewrote `pairings.json`. Only
   *  the local-device map is replaced; pairings stay as this registry holds
   *  them. A vanished file clears the map (fail closed); an unreadable one
   *  keeps the previous view. */
  async function refreshLocalDevices(): Promise<void> {
    let sig: string | null
    try {
      sig = await sigOfFile()
    } catch {
      return
    }
    if (sig === null) {
      localDevices.clear()
      fileSig = ""
      return
    }
    if (sig === fileSig) return
    try {
      const parsed: unknown = JSON.parse(await readFile(pairingsPath, "utf8"))
      if (isPairingsFile(parsed)) {
        replaceLocalDevices(parsed.localDevices)
        fileSig = sig
      }
    } catch {
      /* mid-write or corrupt: keep the last good view */
    }
  }

  // Pairings are loaded lazily (ensureLoaded) on the first list/offer/autoconnect
  // so construction stays synchronous and touches no disk. One shared promise,
  // so a concurrent second caller waits for the load instead of seeing an
  // empty registry.
  let loadPromise: Promise<void> | null = null
  function ensureLoaded(): Promise<void> {
    loadPromise ??= doLoad()
    return loadPromise
  }
  async function storedHostPairing(fingerprint: string): Promise<PairingRecord> {
    const stored = await readStoredPairings()
    const matches = stored.pairings.filter(record => record.fingerprint === fingerprint)
    if (matches.length !== 1 || matches[0]?.scope !== "host") throw new Error("Invalid host pairing")
    return matches[0]
  }
  async function readHostGrant(fingerprint: string): Promise<unknown> {
    if (!manageHostGrants) throw new Error("Host grants are not managed by this registry")
    await ensureLoaded()
    let record = await storedHostPairing(fingerprint)
    if (!Object.hasOwn(record, "hostGrantManaged")) {
      if (!Object.hasOwn(record, "hostGrant") && !managedHosts.has(fingerprint)) return undefined
      // Record the boundary before the grant is used, so that clearing the
      // grant later leaves the pairing closed.
      await persist()
      record = await storedHostPairing(fingerprint)
      if (record.hostGrantManaged !== true) throw new Error("Invalid host pairing")
    }
    return record.hostGrant ?? null
  }
  async function readStoredPairings(): Promise<PairingsFile> {
    const stored: unknown = JSON.parse(await readFile(pairingsPath, "utf8"))
    if (!isPairingsFile(stored)) throw new Error("Invalid pairing store")
    return stored
  }
  /** Bring the host grants held in memory in line with the file before it is
   *  rewritten: the file decides, memory never restores a grant. Returns the
   *  identity of the file that was read. Throws when the file cannot be read,
   *  so that the write is given up. */
  async function mergeStoredHostGrants(): Promise<string | null> {
    const sig = await sigOfFile()
    if (sig === null) {
      if ([...onDisk.values()].some(record => record.scope === "host")) throw new Error("Pairing store is missing")
      return null
    }
    const stored = await readStoredPairings()
    const seen = new Set<string>()
    for (const record of stored.pairings) {
      if (seen.has(record.fingerprint)) throw new Error("Invalid pairing store")
      seen.add(record.fingerprint)
    }
    for (const record of stored.pairings) {
      const { fingerprint } = record
      const granted = Object.hasOwn(record, "hostGrant")
      if (granted || Object.hasOwn(record, "hostGrantManaged")) managedHosts.add(fingerprint)
      let held = pairings.get(fingerprint)
      if (!held) {
        // Gone from memory because it was removed here, or never loaded.
        if (onDisk.has(fingerprint) || revoked.has(fingerprint)) continue
        held = stored.v === LEGACY_PAIRINGS_VERSION ? { ...record, legacy: true } : record
        pairings.set(fingerprint, held)
        onDisk.set(fingerprint, held)
      }
      // A scope changed by another process leaves a closed host pairing. A
      // record paired again since the last write keeps the scope of its offer.
      const rescoped = onDisk.get(fingerprint) === held && held.scope !== record.scope
      if (rescoped) {
        held.scope = "host"
        managedHosts.add(fingerprint)
      }
      if (granted) held.hostGrant = record.hostGrant
      else delete held.hostGrant
      if (managedHosts.has(fingerprint)) held.hostGrantManaged = true
    }
    for (const [fingerprint, record] of onDisk) {
      // Another process removed this host: do not write it back.
      if (record.scope === "host" && !seen.has(fingerprint) && pairings.get(fingerprint) === record) pairings.delete(fingerprint)
    }
    return sig
  }
  async function doLoad(): Promise<void> {
    try {
      const sig = await sigOfFile()
      const raw = await readFile(pairingsPath, "utf8")
      const parsed: unknown = JSON.parse(raw)
      if (isPairingsFile(parsed)) {
        if (sig !== null) fileSig = sig
        replaceLocalDevices(parsed.localDevices)
        const fromV1 = parsed.v === LEGACY_PAIRINGS_VERSION
        for (const rec of parsed.pairings) {
          pairings.set(rec.fingerprint, fromV1 ? { ...rec, legacy: true } : rec)
        }
        for (const rec of parsed.revoked ?? []) {
          if (isRevokedRecord(rec) && tombstoneLive(rec)) revoked.set(rec.fingerprint, rec)
        }
        if (manageHostGrants) {
          for (const [fp, rec] of pairings) onDisk.set(fp, rec)
          if (parsed.pairings.some(rec => Object.hasOwn(rec, "hostGrant") && !Object.hasOwn(rec, "hostGrantManaged"))) {
            await persist().catch(err => log(`[pairing] host grant persist failed: ${errMsg(err)}`))
          }
        }
        const legacy = Array.from(pairings.values()).filter(r => r.legacy)
        if (legacy.length > 0) {
          log(
            `[pairing] ${legacy.length} pairing(s) in ${pairingsPath} use the retired pair/v1 ` +
              `protocol and will not be served (${legacy.map(r => r.name).join(", ")}). ` +
              "Re-pair each client — run `agentproto pair offer` — then " +
              "`agentproto pair revoke <name>` the legacy entry.",
          )
        }
      } else {
        log(`[pairing] ignoring ${pairingsPath}: unrecognised format`)
      }
    } catch (err) {
      if (!isEnoent(err)) {
        log(`[pairing] could not read ${pairingsPath}: ${errMsg(err)}`)
      }
    }
  }

  // Serialize persist() calls through one chain: two calls racing (e.g. a
  // reconnect's `lastSeen` update against a `rename`/`revoke` a user just
  // triggered) would otherwise share the same pid-keyed tmp filename AND —
  // worse — could finish out of start order, so whichever rename() landed
  // last would silently overwrite newer in-memory state with a stale
  // snapshot. Chaining makes each write wait its turn and read `pairings`/
  // `revoked` fresh at that turn, so writes land in call order and every
  // update is durably persisted.
  let persistChain: Promise<void> = Promise.resolve()
  function persist(): Promise<void> {
    const run = persistChain.then(() => doPersist())
    persistChain = run.catch(() => {})
    return run
  }
  /** Apply a local-device change and write it, serialized with every other
   *  write: refresh from disk first so a change another process made is not
   *  clobbered by this registry's stale view. */
  function mutateLocal(apply: () => void): Promise<void> {
    const run = persistChain.then(async () => {
      await refreshLocalDevices()
      apply()
      await doPersist(false)
    })
    persistChain = run.catch(() => {})
    return run
  }
  async function doPersist(refresh = true, attempt = 1): Promise<void> {
    if (refresh) await refreshLocalDevices()
    const storeSig = manageHostGrants ? await mergeStoredHostGrants() : null
    for (const [fp, rec] of revoked) if (!tombstoneLive(rec)) revoked.delete(fp)
    const file: PairingsFile = {
      v: PAIRINGS_VERSION,
      pairings: Array.from(pairings.values()),
      ...(revoked.size > 0 ? { revoked: Array.from(revoked.values()) } : {}),
      ...(localDevices.size > 0 ? { localDevices: Array.from(localDevices.values()) } : {}),
    }
    const written = manageHostGrants ? new Map(pairings) : undefined
    const dir = dirname(pairingsPath)
    await mkdir(dir, { recursive: true })
    const tmp = join(dir, `.${basename(pairingsPath)}.tmp-${process.pid}`)
    await writeFile(tmp, JSON.stringify(file, null, 2) + "\n", { encoding: "utf8", mode: 0o600 })
    await chmod(tmp, 0o600).catch(() => {})
    if (written && (await sigOfFile()) !== storeSig) {
      // The file changed since it was merged: merge the new one instead.
      if (attempt >= 5) throw new Error("Pairing store keeps changing")
      return doPersist(refresh, attempt + 1)
    }
    await rename(tmp, pairingsPath)
    if (written) {
      onDisk = written
      for (const fp of managedHosts) if (!written.has(fp)) managedHosts.delete(fp)
    }
    fileSig = (await sigOfFile()) ?? ""
  }

  // ── connection loop ────────────────────────────────────────────

  interface LoopSpec {
    key: string
    rendezvousUrl: string
    /** Route (dialled) + auth (verified) tokens for this iteration —
     *  recomputed for epoch loops; the derivation is async. */
    tokens: () => RouteAuthTokens | Promise<RouteAuthTokens>
    /** Verify the auth token presented in the sealed hello against this
     *  iteration's `tokens()`. Must be constant-time. */
    verify: (presented: string, expected: RouteAuthTokens) => boolean | Promise<boolean>
    /** Whether to stop after the first successful serve (offers) vs. loop
     *  forever re-parking (reconnect). */
    singleUse: boolean
    /** Should the loop keep running? (e.g. offer not yet expired/spent, or the
     *  pairing still exists). Checked at the top of each iteration. */
    shouldContinue: () => boolean
    /** Set for a revoked pairing's tombstone: after the handshake, send this
     *  frame and close instead of serving (`onPaired` is not called). */
    reject?: ErrorFrame
    /** Build the serve context + persist side-effects on a successful pair. */
    onPaired: (
      session: import("@agentproto/secrets/pairing").PairingSession,
      hello: import("@agentproto/secrets/pairing").PairingHello,
    ) => Promise<PairingChannelContext>
  }

  function startLoop(spec: LoopSpec): ConnectionLoop {
    const existing = loops.get(spec.key)
    if (existing) return existing
    const abort = new AbortController()
    let firstDialSettled = false
    let settleFirstDial!: () => void
    const firstDial = new Promise<void>(resolve => {
      settleFirstDial = resolve
    })
    const markFirstDialSettled = (): void => {
      if (firstDialSettled) return
      firstDialSettled = true
      settleFirstDial()
    }
    const done = runLoop(spec, abort.signal, markFirstDialSettled)
      .catch(err => {
        log(`[pairing] loop ${spec.key} ended: ${errMsg(err)}`)
      })
      .then(() => {
        // A loop that ended by itself (e.g. an expired recovery registration)
        // frees its key so it can be started again.
        if (loops.get(spec.key)?.abort === abort) loops.delete(spec.key)
      })
      .finally(markFirstDialSettled)
    const loop: ConnectionLoop = { abort, done, firstDial }
    loops.set(spec.key, loop)
    return loop
  }

  async function stopLoop(key: string, reason?: typeof REVOKED): Promise<void> {
    const loop = loops.get(key)
    if (!loop) return
    loops.delete(key)
    loop.abort.abort(reason)
    await loop.done.catch(() => {})
  }

  /**
   * "Equal jitter": half the backoff, plus a random share of the other half.
   * Every standing loop (two epochs per pairing, plus recovery) fails at the
   * same instant when the network or the broker blips; without jitter they
   * all re-dial in lockstep, and with a dozen pairings each burst is enough
   * to trip the broker's per-IP upgrade limit (429), which keeps them failing
   * together on every retry.
   */
  function jittered(ms: number): number {
    return ms / 2 + Math.random() * (ms / 2)
  }

  let idleParkTimeouts = 0

  async function runLoop(
    spec: LoopSpec,
    signal: AbortSignal,
    onFirstDialSettled: () => void,
  ): Promise<void> {
    let backoff = reconnectMinMs
    let dialFailures = 0
    let firstDialReported = false
    const reportFirstDial = (): void => {
      if (firstDialReported) return
      firstDialReported = true
      onFirstDialSettled()
    }
    while (!signal.aborted && spec.shouldContinue()) {
      const expected = await spec.tokens()
      let sink: FrameSink
      try {
        sink = await deps.dial(dialUrl(spec.rendezvousUrl, expected.route), signal)
      } catch (err) {
        reportFirstDial()
        if (signal.aborted) break
        dialFailures += 1
        const timedOut =
          err instanceof RendezvousDialTimeoutError ||
          (err instanceof Error && (err as { code?: unknown }).code === "ETIMEDOUT")
        const gate = timedOut ? dialTimeoutGate : dialFailureGate
        const line = gate.onFailure(
          spec.key,
          timedOut
            ? `[pairing] dial ${spec.key} timeout: ${errMsg(err)}`
            : `[pairing] dial ${spec.key} failed: ${errMsg(err)}`,
        )
        if (line) log(line)
        await sleep(jittered(backoff), signal)
        backoff = Math.min(backoff * 2, reconnectMaxMs)
        continue
      }
      // A socket the broker refused on arrival (e.g. `token_in_use` while the
      // previous splice on this route is still tearing down) can come back
      // already closed: its close event fired before we could subscribe, so the
      // handshake would sit out its whole timeout. Treat it as a failed dial.
      if (!sink.isOpen) {
        reportFirstDial()
        if (signal.aborted) break
        dialFailures += 1
        const refused = dialFailureGate.onFailure(
          spec.key,
          `[pairing] dial ${spec.key}: broker closed the socket on arrival (token_in_use or refused); retrying`,
        )
        if (refused) log(refused)
        await sleep(jittered(backoff), signal)
        backoff = Math.min(backoff * 2, reconnectMaxMs)
        continue
      }
      reportFirstDial()
      // Dial succeeded — clear any accumulated suppression for this key so the
      // next outage logs its first failure promptly, and note recovery from a
      // failure streak (the gate's per-minute suppression hides how long an
      // outage lasted).
      dialFailureGate.onSuccess(spec.key)
      dialTimeoutGate.onSuccess(spec.key)
      if (dialFailures > 0) {
        log(`[pairing] dial ${spec.key} succeeded after ${dialFailures} failure(s)`)
        dialFailures = 0
      }
      let parked = false
      const setParked = (value: boolean): void => {
        if (parked === value) return
        parked = value
        if (value) parkedLoopKeys.add(spec.key)
        else parkedLoopKeys.delete(spec.key)
      }
      setParked(true)

      // Make the in-flight handshake abortable: closing the sink on shutdown
      // makes `daemonHandshakeOverSink` reject promptly (transport closed),
      // instead of blocking on its own timeout for up to handshakeTimeoutMs.
      let serving = false
      const onAbort = (): void => {
        // A revoke of a live channel is handled by waitClosed, which tells the
        // client before closing — closing the raw socket here would drop that.
        if (serving && signal.reason === REVOKED) return
        try {
          sink.close("registry shutdown")
        } catch {
          /* already closing */
        }
      }
      signal.addEventListener("abort", onAbort, { once: true })

      try {
        let capturedSession: import("@agentproto/secrets/pairing").PairingSession | null = null
        let capturedHello: import("@agentproto/secrets/pairing").PairingHello | null = null
        let legacyPeer = false
        let wrapped: E2eFrameSink
        let daemonFingerprint: string | undefined
        try {
          const identity = await deps.loadIdentity()
          daemonFingerprint = await identityFingerprint(identity.x25519.pub)
          wrapped = await daemonHandshakeOverSink(
            sink,
            async helloBytes => {
              let hello: import("@agentproto/secrets/pairing").PairingHello
              try {
                hello = decodePairingHello(helloBytes)
              } catch (err) {
                if (!(err instanceof PairingError) || err.code !== "pairing_protocol_outdated") throw err
                // A pair/v1 client: complete ITS handshake only to tell it to
                // re-pair. No auth is checked and nothing is served.
                legacyPeer = true
                return respondToLegacyHandshake(helloBytes, identity)
              }
              const result = await respondToHandshake(hello, {
                identity,
                verifyAuthToken: presented => spec.verify(presented, expected),
              })
              capturedSession = result.session
              capturedHello = hello
              return { reply: encodePairingMessage(result.reply), keys: result.session }
            },
            {
              timeoutMs: handshakeTimeoutMs,
              // Post-handshake close reason (BOOTSTRAP P4 item 2, field
              // evidence: the flaps break AFTER the reply is sent, and the
              // reason was captured at this exact layer and discarded).
              // Gated like the handshake-failure log so a flap's retry loop
              // doesn't bury daemon.log.
              log: line => {
                const gated = handshakeCloseGate.onFailure(spec.key, `[pairing] ${spec.key}: ${line}`)
                if (gated) log(gated)
              },
            },
          )
        } catch (err) {
          if (signal.aborted) break
          // Close the transport this attempt was handed. A handshake timeout
          // (or an identity-load failure before it) rejects without closing,
          // so leaving it here would strand an open socket per failed attempt:
          // a standing reconnect loop re-dials forever, so that is unbounded.
          try {
            sink.close("handshake failed")
          } catch {
            /* already closing */
          }
          // A healthy park can expire before a device arrives. Re-arm at
          // the minimum delay so idle periods don't expand the gap between
          // listening sockets. Reserve exponential backoff for failures.
          if (isIdleParkTimeout(err)) {
            idleParkTimeouts += 1
            backoff = reconnectMinMs
            await sleep(jittered(backoff), signal)
            continue
          }

          const line = handshakeFailureGate.onFailure(
            spec.key,
            `[pairing] handshake for ${spec.key} failed: ${errMsg(err)}`,
          )
          if (line) log(line)
          await sleep(jittered(backoff), signal)
          backoff = Math.min(backoff * 2, reconnectMaxMs)
          continue
        }
        setParked(false)
        handshakeFailureGate.onSuccess(spec.key)
        handshakeCloseGate.onSuccess(spec.key)

        if (legacyPeer) {
          sendOutdatedNotice(wrapped)
          log(`[pairing] told a pair/v1 client on ${spec.key} to re-pair`)
          // Not a success: keep backing off so a v1 client (or anyone replaying
          // a v1 hello) can't spin this loop.
          await sleep(jittered(backoff), signal)
          backoff = Math.min(backoff * 2, reconnectMaxMs)
          continue
        }

        backoff = reconnectMinMs // success resets

        if (!capturedSession || !capturedHello) {
          wrapped.close("internal: missing session")
          continue
        }

        if (spec.reject) {
          // Tombstone: the client proved possession of a revoked pairing's
          // epoch AUTH token and verified our signature — tell it, inside the
          // AEAD channel, that it is unpaired. Never served. `close` flushes
          // the frame first.
          wrapped.send(spec.reject)
          wrapped.close(spec.reject.code)
          log(`[pairing] refused revoked pairing via ${spec.key}`)
          continue
        }

        let ctx: PairingChannelContext
        try {
          ctx = await spec.onPaired(capturedSession, capturedHello)
        } catch (err) {
          log(`[pairing] persist for ${spec.key} failed: ${errMsg(err)}`)
          wrapped.close("persist failed")
          continue
        }

        // One line per handshake: the short device code and the browser's
        // `navigator.storage.persisted()` report (diagnostic only). Reconnect
        // flaps are gated per (loop, value) so a retry storm cannot bury the log.
        {
          // `capturedSession` is assigned inside the handshake callback, so TS
          // narrows it to `never` here; the guard above proved it is set.
          const handshakeSession = capturedSession as import("@agentproto/secrets/pairing").PairingSession
          const persisted: PersistedState | "unknown" = handshakeSession.persisted ?? "unknown"
          const okLine = `[pairing] handshake ok ${codeForFingerprint(ctx.fingerprint)} persisted=${persistedLabel(persisted)}`
          const out =
            ctx.mode === "reconnect"
              ? channelFlapGate.onFailure(`${spec.key}:hs:${persisted}`, okLine)
              : okLine
          if (out) log(out)
          // Why this client's earlier channels ended, as the client noted it
          // (sanitized and bounded when the hello is parsed). JSON quoting
          // keeps a hostile value on its own line.
          // Gated like the line above: a flapping client re-sends them on each retry.
          for (const r of out ? (handshakeSession.closeReports ?? []) : []) {
            log(
              `[pairing] client-close-reason ${codeForFingerprint(ctx.fingerprint)} at=${r.at}` +
                `${r.ms !== undefined ? ` after=${r.ms}ms` : ""} source=${r.source}` +
                `${r.code !== undefined ? ` code=${r.code}` : ""} reason=${JSON.stringify(r.reason)}` +
                `${r.ctx ? ` ctx=${JSON.stringify(r.ctx)}` : ""}`,
            )
          }
        }

        serving = true
        const gate = ctx.pending ? pending.get(ctx.fingerprint)?.gate : undefined
        if (gate) gate.live = wrapped
        const handle = deps.serve(gate ? gatePendingSink(wrapped, gate) : wrapped, {
          ...ctx,
          ...(daemonFingerprint ? { daemonFingerprint } : {}),
        })
        channels.add(handle)
        if (!ctx.pending) {
          onlineCounts.set(ctx.fingerprint, (onlineCounts.get(ctx.fingerprint) ?? 0) + 1)
        }
        const upLine =
          ctx.mode === "reconnect"
            ? channelFlapGate.onFailure(`${spec.key}:up`, `[pairing] channel up (${ctx.mode}) for ${ctx.fingerprint} via ${spec.key}`)
            : `[pairing] channel up (${ctx.mode}) for ${ctx.fingerprint} via ${spec.key}`
        if (upLine) log(upLine)

        const upAt = now()
        const closeReason = await waitClosed(wrapped, signal)
        channels.delete(handle)
        await handle.close().catch(() => {})
        const remaining = (onlineCounts.get(ctx.fingerprint) ?? 1) - 1
        if (remaining > 0) onlineCounts.set(ctx.fingerprint, remaining)
        else onlineCounts.delete(ctx.fingerprint)
        // The close reason is the diagnostic when a channel dies right after
        // coming up (the observed E2E flap: Noise OK, then the connection
        // breaks before/at the first forwarded request) — name it when the
        // remote told us why, "remote closed without a reason" otherwise.
        const closeMsg = `[pairing] channel closed (${ctx.mode}) for ${ctx.fingerprint}${
          closeReason !== undefined ? `: ${closeReason}` : " (remote closed without a reason)"
        } after ${Math.max(0, now() - upAt)} ms`
        const closeLine =
          ctx.mode === "reconnect" ? channelFlapGate.onFailure(`${spec.key}:closed`, closeMsg) : closeMsg
        if (closeLine) log(closeLine)

        if (spec.singleUse) break
      } finally {
        setParked(false)
        signal.removeEventListener("abort", onAbort)
      }
    }
    reportFirstDial()
  }

  // ── offer handling ─────────────────────────────────────────────

  async function createOffer(input: CreateOfferInput = {}): Promise<CreatedOffer> {
    await ensureLoaded()
    sweepExpiredPending()
    // Precedence (PLAN deliverable 2): `--rendezvous` flag → `pairing.rendezvous`
    // in config → hosted default. A configured empty string is an explicit
    // opt-out (deliverable 4b): no default applies, so an offer without an
    // explicit `--rendezvous` fails closed — the reachable form of the branch
    // that used to fire whenever nothing was configured.
    let rendezvousUrl: string
    let rendezvousIsHostedDefault = false
    if (input.rendezvousUrl) {
      rendezvousUrl = input.rendezvousUrl
    } else if (deps.defaultRendezvousUrl !== undefined) {
      if (deps.defaultRendezvousUrl === "") {
        throw new PairingError(
          "malformed_offer",
          'rendezvous disabled — pairing.rendezvous is set to "" (explicit opt-out); ' +
            "pass --rendezvous to route this offer through a specific broker",
        )
      }
      rendezvousUrl = deps.defaultRendezvousUrl
    } else {
      rendezvousUrl = HOSTED_RENDEZVOUS_URL
      rendezvousIsHostedDefault = true
    }
    const identity = await deps.loadIdentity()
    const secret = b64url(randomBytes(16))
    const { route, auth } = await deriveOfferTokens(secret)
    const ttlMs = input.ttlMs ?? DEFAULT_TTL_MS
    const exp = Math.floor((now() + ttlMs) / 1000)
    const scope = input.scope
    offers.set(route, { route, auth, exp, spent: false, rendezvousUrl, ...(scope ? { scope } : {}) })

    const fingerprint = await identityFingerprint(identity.x25519.pub)
    const url = encodeOfferUrl({
      v: OFFER_VERSION,
      rendezvousUrl,
      fingerprint,
      daemonX25519Pub: identity.x25519.pub,
      daemonEd25519Pub: identity.ed25519.pub,
      secret,
      exp,
      ...(scope ? { scope } : {}),
    })

    startOfferLoop({ route, auth }, rendezvousUrl)
    log(
      `[pairing] offer minted (exp ${new Date(exp * 1000).toISOString()}) via ${rendezvousUrl}` +
        (rendezvousIsHostedDefault ? " (hosted default)" : "") +
        (scope === "host" ? " [HOST-SCOPED]" : ""),
    )
    return { secret, exp, url, fingerprint, rendezvousUrl, rendezvousIsHostedDefault, ...(scope ? { scope } : {}) }
  }

  function offerValid(route: string): boolean {
    const entry = offers.get(route)
    return !!entry && !entry.spent && entry.exp * 1000 > now()
  }

  function startOfferLoop(tokens: RouteAuthTokens, rendezvousUrl: string): void {
    const { route } = tokens
    startLoop({
      key: `offer:${route}`,
      rendezvousUrl,
      tokens: () => tokens,
      shouldContinue: () => offerValid(route),
      singleUse: true,
      verify: presented => {
        const entry = offers.get(route)
        if (!entry || entry.spent || entry.exp * 1000 <= now()) return false
        // The AUTH token, never the route: the broker knows the route.
        if (!constantTimeEqual(presented, entry.auth)) return false
        entry.spent = true // SPEND — single use, and only on a correct auth
        return true
      },
      onPaired: async (session, hello) => {
        const pairRoot = await derivePairRoot(session)
        const fingerprint = session.peerFingerprint
        const nowIso = new Date(now()).toISOString()
        // The offer's OWN recorded scope — never anything the client's hello
        // claims (it has no scope field at all). `entry` is this offer's
        // OfferEntry, looked up by route, which `verify` already confirmed
        // above (it only returns true for a live, unspent, matching entry).
        const entry = offers.get(route)
        const expMs = (entry?.exp ?? 0) * 1000
        const name = session.clientName ?? fingerprint
        // First contact is PENDING: the handshake makes the pairing record in
        // memory only, and the operator must confirm it before it is
        // persisted or can drive anything (AIP-59 §3.7).
        pending.set(fingerprint, {
          record: {
            id: fingerprint,
            fingerprint,
            code: codeForFingerprint(fingerprint),
            name,
            createdAt: nowIso,
            expiresAt: new Date(expMs).toISOString(),
            rendezvousUrl,
            ...(entry?.scope ? { scope: entry.scope } : {}),
          },
          clientPub: hello.ePub,
          pairRoot,
          ...(session.recovery ? { recovery: session.recovery } : {}),
          expMs,
          gate: { open: false, live: null },
        })
        log(
          `[pairing] pending ${fingerprint} (${name}), code ${codeForFingerprint(fingerprint)}; ` +
            `run \`agentproto pair confirm ${codeForFingerprint(fingerprint)}\``,
        )
        return {
          mode: "offer",
          fingerprint,
          name,
          pending: true,
          ...(entry?.scope ? { scope: entry.scope } : {}),
        }
      },
    })
  }

  // ── reconnect handling ─────────────────────────────────────────

  function recoveryUsable(rec: PairingRecord): boolean {
    const r = rec.recovery
    return (
      !!r && !rec.legacy && Date.parse(r.expiresAt) > now()
    )
  }

  /** The standing connection a recovering device reaches (see "Recovery"). */
  function startRecoveryLoop(record: PairingRecord): ConnectionLoop | undefined {
    if (!record.recovery || record.legacy) return undefined
    return startLoop({
      key: `recover:${record.fingerprint}`,
      rendezvousUrl: record.rendezvousUrl,
      tokens: () => ({ route: record.recovery?.route ?? "", auth: "" }),
      shouldContinue: () => pairings.get(record.fingerprint) === record && recoveryUsable(record),
      singleUse: false,
      verify: async presented => {
        const reg = record.recovery
        if (!reg || !recoveryUsable(record)) return false
        // Constant-time on the HASH of the proof; the proof itself is never stored.
        // A correct proof is always honoured (until expiry): the route is public to
        // the broker, so wrong proofs must not be able to lock the owner out.
        if (constantTimeEqual(await recoveryVerifier(presented), reg.verifier)) return true
        if (reg.failures < recoveryMaxFailures) {
          reg.failures += 1
          if (reg.failures >= recoveryMaxFailures) {
            log(`[pairing] recovery for ${codeForFingerprint(record.fingerprint)}: ${reg.failures} wrong proofs, throttling further ones`)
          }
          void persist().catch(err => log(`[pairing] recovery failure persist failed: ${errMsg(err)}`))
        } else {
          // Past the ceiling: slow every further guess (256-bit secret, so guessing is
          // infeasible anyway) without burning the owner's budget or the disk.
          await new Promise(resolve => setTimeout(resolve, RECOVERY_THROTTLE_MS))
        }
        return false
      },
      onPaired: async (session, _hello) => {
        const current = pairings.get(record.fingerprint)
        const next = session.recovery
        if (current !== record || !record.recovery) throw new Error("pairing no longer recoverable")
        if (!next) throw new Error("recovery hello carried no renewed secret")
        for (const other of pairings.values()) {
          if (other !== record && other.recovery?.route === next.route) {
            throw new Error("recovery route already in use")
          }
        }
        // Rotate: the new session's root replaces the old one and the secret is
        // renewed; revert in memory if the write fails so memory = disk.
        const before = { pairRoot: record.pairRoot, recovery: record.recovery, lastSeen: record.lastSeen }
        record.pairRoot = await derivePairRoot(session)
        record.recovery = {
          route: next.route,
          verifier: next.verifier,
          expiresAt: new Date(now() + recoveryTtlMs).toISOString(),
          failures: 0,
        }
        record.lastSeen = new Date(now()).toISOString()
        try {
          await persist()
        } catch (err) {
          Object.assign(record, before)
          throw err
        }
        // The old key must stop working: drop the epoch loops parked on (and any
        // channel served with) the previous root, and park on the new one.
        await stopLoop(`pair:${record.fingerprint}:cur`)
        await stopLoop(`pair:${record.fingerprint}:prev`)
        startReconnectLoops(record)
        log(`[pairing] recovered ${record.fingerprint} (${record.name}): key rotated`)
        return {
          mode: "reconnect",
          fingerprint: record.fingerprint,
          name: record.name,
          ...(record.scope ? { scope: record.scope } : {}),
        }
      },
    })
  }

  function startReconnectLoops(record: PairingRecord): ConnectionLoop[] {
    const started: ConnectionLoop[] = []
    const recovery = startRecoveryLoop(record)
    if (recovery) started.push(recovery)
    // Two standing connections — current + previous epoch — so a client whose
    // clock sits on either side of the UTC-day boundary can still splice.
    for (const slot of ["cur", "prev"] as const) {
      const epochOf = () => (slot === "cur" ? currentEpoch(now()) : currentEpoch(now()) - 1)
      started.push(startLoop({
        key: `pair:${record.fingerprint}:${slot}`,
        rendezvousUrl: record.rendezvousUrl,
        tokens: () => deriveEpochTokens(record.pairRoot, epochOf()),
        shouldContinue: () => pairings.has(record.fingerprint),
        singleUse: false,
        // A legacy (v1) pairing is parked on only so its client can be told to
        // re-pair; it never authenticates, whatever it presents.
        verify: (presented, expected) =>
          !record.legacy && constantTimeEqual(presented, expected.auth),
        onPaired: async (session, _hello) => {
          const existing = pairings.get(record.fingerprint)
          if (existing) {
            existing.lastSeen = new Date(now()).toISOString()
            if (existing.recovery) {
              existing.recovery.expiresAt = new Date(now() + recoveryTtlMs).toISOString()
              existing.recovery.failures = 0
              startRecoveryLoop(existing)
            }
            await persist().catch(err => log(`[pairing] lastSeen persist failed: ${errMsg(err)}`))
          }
          // Silence unused-session lint while keeping the signature uniform.
          void session
          return {
            mode: "reconnect",
            fingerprint: record.fingerprint,
            name: existing?.name ?? record.name,
            ...(record.scope ? { scope: record.scope } : {}),
          }
        },
      }))
    }
    return started
  }

  function startTombstoneLoops(rec: RevokedPairingRecord): ConnectionLoop[] {
    const started: ConnectionLoop[] = []
    const recovery = rec.recovery
    if (recovery) {
      started.push(startLoop({
        key: `revoked:${rec.fingerprint}:recover`,
        rendezvousUrl: rec.rendezvousUrl,
        tokens: () => ({ route: recovery.route, auth: "" }),
        shouldContinue: () => revoked.get(rec.fingerprint) === rec && tombstoneLive(rec),
        singleUse: false,
        verify: async presented => constantTimeEqual(await recoveryVerifier(presented), recovery.verifier),
        reject: revokedFrame(),
        onPaired: async () => {
          throw new Error("unreachable: a tombstone never serves")
        },
      }))
    }
    for (const slot of ["cur", "prev"] as const) {
      const epochOf = () => (slot === "cur" ? currentEpoch(now()) : currentEpoch(now()) - 1)
      const tokensFor = () => rec.routes.find(r => r.epoch === epochOf())
      started.push(startLoop({
        key: `revoked:${rec.fingerprint}:${slot}`,
        rendezvousUrl: rec.rendezvousUrl,
        tokens: () => tokensFor() ?? { route: "", auth: "" },
        shouldContinue: () =>
          revoked.get(rec.fingerprint) === rec && tombstoneLive(rec) && tokensFor() !== undefined,
        singleUse: false,
        // The AUTH token, never the route: the broker knows every route, and a
        // tombstone must not become a way for it to probe revocation state.
        verify: (presented, expected) => expected.auth !== "" && constantTimeEqual(presented, expected.auth),
        reject: revokedFrame(),
        onPaired: async () => {
          throw new Error("unreachable: a tombstone never serves")
        },
      }))
    }
    return started
  }

  function tombstoneLive(rec: RevokedPairingRecord): boolean {
    return Date.parse(rec.expiresAt) > now()
  }

  async function startAutoconnect(): Promise<void> {
    await ensureLoaded()
    sweepExpiredPending()
    for (const record of pairings.values()) {
      startReconnectLoops(record)
    }
    for (const rec of revoked.values()) {
      startTombstoneLoops(rec)
    }
    if (pairings.size > 0) {
      log(`[pairing] autoconnect: standing connections for ${pairings.size} pairing(s)`)
    }
  }

  async function reconnect(): Promise<{ restarted: number; skippedOnline: number; parked: number }> {
    await ensureLoaded()
    if (shuttingDown) return { restarted: 0, skippedOnline: 0, parked: parkedLoopKeys.size }
    let restarted = 0
    let skippedOnline = 0
    const firstDials: Promise<void>[] = []
    for (const record of Array.from(pairings.values())) {
      if (isOnline(record.fingerprint)) {
        skippedOnline++
        continue
      }
      await stopLoop(`pair:${record.fingerprint}:cur`)
      await stopLoop(`pair:${record.fingerprint}:prev`)
      await stopLoop(`recover:${record.fingerprint}`)
      for (const loop of startReconnectLoops(record)) firstDials.push(loop.firstDial)
      restarted++
    }
    for (const rec of Array.from(revoked.values())) {
      await stopLoop(`revoked:${rec.fingerprint}:cur`)
      await stopLoop(`revoked:${rec.fingerprint}:prev`)
      await stopLoop(`revoked:${rec.fingerprint}:recover`)
      for (const loop of startTombstoneLoops(rec)) firstDials.push(loop.firstDial)
    }
    // Report after each restarted loop's first dial has settled, so the counts
    // say whether the loops actually parked at the broker rather than just
    // how many were launched.
    await Promise.all(firstDials)
    const parked = parkedLoopKeys.size
    log(
      `[pairing] reconnect: re-dialed ${restarted} pairing(s), ${skippedOnline} already online, ` +
        `${parked} loop(s) parked`,
    )
    return { restarted, skippedOnline, parked }
  }

  // ── revocation ─────────────────────────────────────────────────

  /** Tombstones matching a fingerprint or name (all of them for `undefined`). */
  function findTombstones(idOrName: string | undefined): RevokedPairingRecord[] {
    if (idOrName === undefined) return Array.from(revoked.values())
    const exact = revoked.get(idOrName)
    if (exact) return [exact]
    return Array.from(revoked.values()).filter(rec => rec.name === idOrName)
  }

  async function stopTombstoneLoops(fingerprint: string): Promise<void> {
    await stopLoop(`revoked:${fingerprint}:cur`)
    await stopLoop(`revoked:${fingerprint}:prev`)
    await stopLoop(`revoked:${fingerprint}:recover`)
  }

  async function purgeRevoked(idOrName?: string): Promise<string[]> {
    await ensureLoaded()
    const targets = findTombstones(idOrName)
    if (targets.length === 0) return []
    for (const rec of targets) revoked.delete(rec.fingerprint)
    await persist()
    for (const rec of targets) {
      await stopTombstoneLoops(rec.fingerprint)
      log(`[pairing] purged revoked ${rec.fingerprint} (${rec.name})`)
    }
    return targets.map(rec => rec.fingerprint)
  }

  async function revoke(idOrName: string, opts: RevokeOptions = {}): Promise<boolean> {
    await ensureLoaded()
    const force = opts.force === true
    let target: PairingRecord | undefined = pairings.get(idOrName)
    if (!target) {
      for (const rec of pairings.values()) {
        if (rec.name === idOrName) {
          target = rec
          break
        }
      }
    }
    if (!target) {
      // A forced revoke of an already revoked pairing drops its tombstone; a
      // local device with the same name is still revoked below.
      const purgedTombstone = force && (await purgeRevoked(idOrName)).length > 0
      await refreshLocalDevices()
      const device = findLocalDevice(idOrName)
      if (!device) return purgedTombstone
      // No tombstone, no loops: a local device never rendezvoused. The map is
      // updated before this resolves, so the next verify already rejects it.
      await mutateLocal(() => void localDevices.delete(device.fingerprint))
      log(`[pairing] revoked local device ${device.fingerprint} (${device.name})`)
      return true
    }
    pairings.delete(target.fingerprint)
    let tombstone: RevokedPairingRecord | null = null
    // No tombstone for a legacy (v1) pairing: its client can only be told to
    // re-pair (see "Legacy"), which a v1 client can't act on as "revoked".
    if (force && revoked.has(target.fingerprint)) {
      revoked.delete(target.fingerprint)
      await stopTombstoneLoops(target.fingerprint)
    }
    if (!force && revokedGraceMs > 0 && !target.legacy) {
      const at = now()
      const expiresAt = at + revokedGraceMs
      const routes: RevokedPairingRecord["routes"] = []
      for (let e = currentEpoch(at) - 1; e <= currentEpoch(expiresAt); e++) {
        routes.push({ epoch: e, ...(await deriveEpochTokens(target.pairRoot, e)) })
      }
      tombstone = {
        fingerprint: target.fingerprint,
        name: target.name,
        rendezvousUrl: target.rendezvousUrl,
        revokedAt: new Date(at).toISOString(),
        expiresAt: new Date(expiresAt).toISOString(),
        routes,
      }
      if (target.recovery) tombstone.recovery = { route: target.recovery.route, verifier: target.recovery.verifier }
      revoked.set(target.fingerprint, tombstone)
    }
    let unsaved: unknown
    try {
      await persist()
    } catch (err) {
      // An unreadable store is never rewritten, but the channel still closes.
      if (!manageHostGrants) throw err
      unsaved = err
    }
    // Stop serving/parking on this pairing's tokens. A live channel is told
    // `pairing_revoked` before it closes (see waitClosed).
    await stopLoop(`pair:${target.fingerprint}:cur`, REVOKED)
    await stopLoop(`pair:${target.fingerprint}:prev`, REVOKED)
    await stopLoop(`recover:${target.fingerprint}`, REVOKED)
    if (tombstone) startTombstoneLoops(tombstone)
    if (unsaved) throw unsaved
    log(`[pairing] revoked ${target.fingerprint} (${target.name})${force ? " (forced, no tombstone)" : ""}`)
    return true
  }

  async function listPending(): Promise<PendingPairing[]> {
    sweepExpiredPending()
    return Array.from(pending.values())
      .map(e => ({ ...e.record }))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  }

  async function confirmPending(codeOrFingerprint: string): Promise<PendingDecisionResult> {
    await ensureLoaded()
    sweepExpiredPending()
    const match = findPending(codeOrFingerprint)
    if ("error" in match) {
      return {
        ok: false,
        reason: match.error,
        message: pendingDecisionMessage(match.error, codeOrFingerprint),
      }
    }
    const entry = match.entry
    pending.delete(entry.record.fingerprint)
    const nowIso = new Date(now()).toISOString()
    const record: PairingRecord = {
      clientPub: entry.clientPub,
      name: entry.record.name,
      fingerprint: entry.record.fingerprint,
      createdAt: nowIso,
      lastSeen: nowIso,
      pairRoot: entry.pairRoot,
      rendezvousUrl: entry.record.rendezvousUrl,
      ...(entry.record.scope ? { scope: entry.record.scope } : {}),
      ...(entry.recovery
        ? {
            recovery: {
              route: entry.recovery.route,
              verifier: entry.recovery.verifier,
              expiresAt: new Date(now() + recoveryTtlMs).toISOString(),
              failures: 0,
            },
          }
        : {}),
    }
    pairings.set(record.fingerprint, record)
    revoked.delete(record.fingerprint)
    await persist()
    // Open the live first-contact channel, then start standing reconnects for
    // every later use.
    entry.gate.open = true
    if (entry.gate.live?.isOpen) {
      onlineCounts.set(record.fingerprint, (onlineCounts.get(record.fingerprint) ?? 0) + 1)
    }
    startReconnectLoops(record)
    log(`[pairing] confirmed ${record.fingerprint} (${record.name})`)
    return { ok: true }
  }

  async function declinePending(codeOrFingerprint: string): Promise<PendingDecisionResult> {
    sweepExpiredPending()
    const match = findPending(codeOrFingerprint)
    if ("error" in match) {
      return {
        ok: false,
        reason: match.error,
        message: pendingDecisionMessage(match.error, codeOrFingerprint),
      }
    }
    const entry = match.entry
    pending.delete(entry.record.fingerprint)
    entry.gate.open = false
    try {
      entry.gate.live?.close("pairing declined")
    } catch {
      /* already closing */
    }
    log(`[pairing] declined pending ${entry.record.fingerprint} (${entry.record.name})`)
    return { ok: true }
  }

  async function list(): Promise<PairingRecord[]> {
    await ensureLoaded()
    sweepExpiredPending()
    await refreshLocalDevices()
    return [
      ...Array.from(pairings.values()).map(({ recovery: _recovery, hostGrant: _hostGrant, hostGrantManaged: _hostGrantManaged, ...r }) => ({ ...r })),
      ...Array.from(localDevices.values()).map(localDeviceView),
    ]
  }

  function findLocalDevice(idOrName: string): LocalDeviceRecord | undefined {
    const byFp = localDevices.get(idOrName)
    if (byFp) return byFp
    for (const rec of localDevices.values()) if (rec.name === idOrName) return rec
    return undefined
  }

  function localDeviceView(rec: LocalDeviceRecord): PairingRecord {
    return {
      clientPub: "",
      name: rec.name,
      fingerprint: rec.fingerprint,
      createdAt: rec.createdAt,
      lastSeen: rec.createdAt,
      pairRoot: "",
      rendezvousUrl: "",
      local: true,
    }
  }

  async function mintLocalDevice(input: { name: string }): Promise<LocalDeviceCredential> {
    const name = input.name.trim()
    if (!name) throw new Error("device name must not be empty")
    await ensureLoaded()
    const rec = newLocalDevice(name, new Date(now()).toISOString())
    await mutateLocal(() => void localDevices.set(rec.fingerprint, rec))
    // The bearer is deliberately absent from this line.
    log(`[pairing] minted local device ${rec.fingerprint} (${rec.name})`)
    return {
      bearer: deriveLocalBearer(rec),
      fingerprint: rec.fingerprint,
      name: rec.name,
      createdAt: rec.createdAt,
    }
  }

  async function verifyDeviceBearer(
    bearer: string,
  ): Promise<{ fingerprint: string; name: string } | null> {
    await ensureLoaded()
    await refreshLocalDevices()
    const parsed = parseLocalBearer(bearer)
    const rec = parsed ? localDevices.get(parsed.fingerprint) : undefined
    return verifyLocalBearer(rec, parsed) && rec ? { fingerprint: rec.fingerprint, name: rec.name } : null
  }

  // Named `renamePairing`, not `rename` — this closure also calls the
  // `node:fs/promises` `rename` (in `persist()`'s atomic write) and a same-
  // named local function here would shadow that import for the rest of the
  // closure, silently breaking every persist. Exposed on the returned
  // registry as `rename`; only the internal binding avoids the collision.
  async function renamePairing(idOrName: string, newName: string): Promise<boolean> {
    const trimmed = newName.trim()
    if (!trimmed) throw new Error("device name must not be empty")
    await ensureLoaded()
    let target: PairingRecord | undefined = pairings.get(idOrName)
    if (!target) {
      for (const rec of pairings.values()) {
        if (rec.name === idOrName) {
          target = rec
          break
        }
      }
    }
    if (!target) {
      await refreshLocalDevices()
      const device = findLocalDevice(idOrName)
      if (!device) return false
      await mutateLocal(() => {
        const current = localDevices.get(device.fingerprint)
        if (current) current.name = trimmed
      })
      log(`[pairing] renamed ${device.fingerprint} to "${trimmed}"`)
      return true
    }
    target.name = trimmed
    await persist()
    log(`[pairing] renamed ${target.fingerprint} to "${trimmed}"`)
    return true
  }

  function isOnline(fingerprint: string): boolean {
    return (onlineCounts.get(fingerprint) ?? 0) > 0
  }

  async function shutdown(): Promise<void> {
    if (shuttingDown) return
    shuttingDown = true
    for (const key of Array.from(loops.keys())) {
      await stopLoop(key)
    }
    for (const handle of Array.from(channels)) {
      await handle.close().catch(() => {})
    }
    channels.clear()
    for (const entry of pending.values()) {
      entry.gate.open = false
      try {
        entry.gate.live?.close("registry shutdown")
      } catch {
        /* already closing */
      }
    }
    pending.clear()
  }

  function memoryStats(): Record<string, number> {
    return {
      pairings: pairings.size,
      revoked: revoked.size,
      offers: offers.size,
      loops: loops.size,
      parked: parkedLoopKeys.size,
      idleParkTimeouts,
      channels: channels.size,
      online: onlineCounts.size,
      localDevices: localDevices.size,
      pending: pending.size,
    }
  }

  return {
    createOffer,
    list,
    listPending,
    confirmPending,
    declinePending,
    rename: renamePairing,
    revoke,
    purgeRevoked,
    isOnline,
    memoryStats,
    startAutoconnect,
    reconnect,
    shutdown,
    readHostGrant,
    mintLocalDevice,
    verifyDeviceBearer,
  }
}

// ── helpers ────────────────────────────────────────────────────

function dialUrl(rendezvousUrl: string, token: string): string {
  const sep = rendezvousUrl.includes("?") ? "&" : "?"
  return `${rendezvousUrl}${sep}side=daemon&t=${encodeURIComponent(token)}`
}

/** Tell a pair/v1 peer to re-pair, over the notice-only channel, then close. */
function sendOutdatedNotice(sink: E2eFrameSink): void {
  sink.send({ t: "error", code: "pairing_protocol_outdated", message: PAIRING_PROTOCOL_OUTDATED_MESSAGE })
  sink.send({
    t: "hello",
    // Deliberately not TUNNEL_VERSION: a v1 client reports an unknown version
    // verbatim, which is how the notice reaches its user (see
    // OUTDATED_HELLO_VERSION).
    version: OUTDATED_HELLO_VERSION as "agentproto/tunnel/v1",
    capabilities: { pty: false },
    label: "pairing_protocol_outdated",
  })
  // close() flushes already-queued frames before closing the transport.
  sink.close("pairing_protocol_outdated")
}

/** Abort reason for a loop stopped by `revoke` — its live channel, if any, is
 *  told `pairing_revoked` before it closes. */
const REVOKED = Symbol("pairing revoked")

/** Resolve when the sink closes (or `signal` aborts, closing it first) — with
 *  the close reason the remote gave, when any, so the caller's log can say WHY
 *  the channel came down. */
export function waitClosed(sink: E2eFrameSink, signal: AbortSignal): Promise<string | undefined> {
  return new Promise(resolve => {
    if (!sink.isOpen) {
      resolve(undefined)
      return
    }
    let settled = false
    let offClose = (): void => {}
    const onAbort = (): void => {
      if (signal.reason === REVOKED) {
        sink.send(revokedFrame())
        sink.close(PAIRING_REVOKED_CODE)
      } else {
        sink.close("registry shutdown")
      }
      finish("registry shutdown")
    }
    const finish = (reason: string | undefined): void => {
      if (settled) return
      settled = true
      offClose()
      signal.removeEventListener("abort", onAbort)
      resolve(reason)
    }
    offClose = sink.onClose(reason => finish(reason))
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort)
  })
}

export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) return resolve()
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    if (typeof timer.unref === "function") timer.unref()
    signal.addEventListener("abort", onAbort, { once: true })
  })
}

function isPairingsFile(v: unknown): v is PairingsFile {
  if (typeof v !== "object" || v === null) return false
  const rec = v as Record<string, unknown>
  if (rec["v"] !== PAIRINGS_VERSION && rec["v"] !== LEGACY_PAIRINGS_VERSION) return false
  if (!Array.isArray(rec["pairings"])) return false
  return rec["pairings"].every(isPairingRecord)
}

function isPairingRecord(v: unknown): v is PairingRecord {
  if (typeof v !== "object" || v === null) return false
  const r = v as Record<string, unknown>
  return (
    typeof r["clientPub"] === "string" &&
    typeof r["name"] === "string" &&
    typeof r["fingerprint"] === "string" &&
    typeof r["createdAt"] === "string" &&
    typeof r["lastSeen"] === "string" &&
    typeof r["pairRoot"] === "string" &&
    typeof r["rendezvousUrl"] === "string"
  )
}

/** The daemon-side handshake waited out its whole timeout without a single
 *  frame: nobody was on the other end of the park. `awaitHandshakeFrame`
 *  (`@agentproto/acp/tunnel`) is the only source of this exact error. */
function isIdleParkTimeout(err: unknown): boolean {
  return err instanceof E2eError && err.code === "decode" && err.message === "handshake timed out"
}

function isRevokedRecord(v: unknown): v is RevokedPairingRecord {
  if (typeof v !== "object" || v === null) return false
  const r = v as Record<string, unknown>
  return (
    typeof r["fingerprint"] === "string" &&
    typeof r["name"] === "string" &&
    typeof r["rendezvousUrl"] === "string" &&
    typeof r["revokedAt"] === "string" &&
    typeof r["expiresAt"] === "string" &&
    Array.isArray(r["routes"]) &&
    r["routes"].every(x => {
      if (typeof x !== "object" || x === null) return false
      const t = x as Record<string, unknown>
      return typeof t["epoch"] === "number" && typeof t["route"] === "string" && typeof t["auth"] === "string"
    })
  )
}

function isEnoent(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "ENOENT"
  )
}

function persistedLabel(state: PersistedState | "unknown"): string {
  return state
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

function scalarString(value: unknown): string | undefined {
  if (typeof value === "string") return nonEmptyString(value)
  if (typeof value === "number" && Number.isFinite(value)) return String(value)
  return undefined
}

function describeError(err: unknown, seen: Set<object>, depth: number): string {
  if (err === null || typeof err !== "object") return String(err)
  if (seen.has(err)) return "…"
  if (depth > 2) return String(err)
  seen.add(err)
  const e = err as Record<string, unknown>
  const name = nonEmptyString(e["name"])
  const message = nonEmptyString(e["message"])
  const code = nonEmptyString(e["code"])
  const syscall = nonEmptyString(e["syscall"])
  const address = nonEmptyString(e["address"])
  const port = scalarString(e["port"])
  const endpoint = address && port ? `${address}:${port}` : address ?? (port ? `:${port}` : undefined)
  const childList = depth < 2 && Array.isArray(e["errors"]) ? e["errors"] : []
  // Ordinary errors with a message keep their previous one-line text. Only
  // aggregate/empty-message errors (and child errors inside them) need the
  // structured fields.
  if (depth === 0 && message && childList.length === 0) return message
  const childTexts = childList.map(child => describeError(child, seen, depth + 1)).filter(Boolean)
  const childCodes = childList
    .map(child =>
      child !== null && typeof child === "object"
        ? nonEmptyString((child as Record<string, unknown>)["code"])
        : undefined,
    )
    .filter((childCode): childCode is string => Boolean(childCode))

  let head: string
  if (message) {
    head = name && name !== "Error" && !message.includes(name) ? `${name}: ${message}` : message
  } else if (name) {
    head = name
  } else {
    head = String(err)
  }

  const details: string[] = []
  if (code && !head.includes(code)) details.push(`code=${code}`)
  if (syscall && !head.includes(syscall)) details.push(`syscall=${syscall}`)
  if (endpoint && !head.includes(endpoint)) details.push(endpoint)
  if (childCodes.length > 0) details.push(`errors=${childCodes.join(",")}`)
  if (childTexts.length > 0) details.push(childTexts.join("; "))
  return details.length > 0 ? `${head} (${details.join(", ")})` : head
}

/** Keep in sync with `@agentproto/pairing`'s `errMsg`: a bare `err.message`
 *  is empty for Node's happy-eyeballs `AggregateError`. */
function errMsg(err: unknown): string {
  if (typeof err === "string") return err
  return describeError(err, new Set<object>(), 0)
}
