/**
 * PARENT RELAY: reporting UP from inside a box (E2B / computer-use) to a
 * parent session that lives in the HOST daemon's registry.
 *
 * The problem (see `docs/lineage-handover.md`, section "Known gap - sessions
 * running INSIDE a box"): a session spawned inside a sandbox box runs
 * against the BOX daemon's own registry. The parent lives in the HOST
 * daemon's registry, so the box row has no `parentSessionId` and
 * `message_parent` fails with "no recorded parent".
 *
 * The mechanism implemented here is the DESIGN's push channel:
 *
 *  1. HOST: at spawn time the host knows the parent session id and the box
 *     session's own host-side proxy row. It mints a SHORT-LIVED,
 *     SINGLE-SESSION-SCOPED token bound to that pair and forwards
 *     `{ sessionId, url, token }` (a "remote parent") into the box's own
 *     `agent_start` (see `session-spawn.ts`'s `bootSandboxAgentSession`).
 *     The box stores the non-secret part on its row as `remoteParent`
 *     instead of `parentSessionId`; the TOKEN stays in memory (see
 *     `rememberRelayToken`) and never reaches a descriptor or the disk.
 *  2. BOX: `message_parent` sees the remote parent and POSTs the envelope
 *     to the host's relay endpoint instead of looking the parent up in the
 *     box registry. The payload carries only the message itself - never the
 *     recipient.
 *  3. HOST: the relay endpoint authenticates the token, resolves the
 *     session ids FROM THE TOKEN (never from the payload) and delivers
 *     through the ordinary `registry.sendMessage` path - so the parent sees
 *     a normal `session-message`, with the same kind/urgency semantics.
 *
 * Token lifecycle:
 *  - BOX: the raw token lives in memory only (never on a descriptor, a
 *    summary, a log or `sessions.json`). Nothing about it is persisted on
 *    the box: a box session does not outlive its box daemon, and a restarted
 *    box session gets a FRESH token from the host's restart path.
 *  - HOST: only the token's SHA-256 hash is kept, in memory and in
 *    `parent-relay-grants.json` (0600, next to the sessions registry's
 *    state), reloaded at boot so a host daemon restart keeps live relays.
 *  - A grant SLIDES on every successful use and is RENEWED by the periodic
 *    sweep while both its sessions are live; it is REVOKED when the box
 *    session or the parent ends / is archived / is forgotten, when the box
 *    boot fails, and by the sweep once either session is dead. Expired
 *    grants are pruned. A grant minted from the PROVEN public-origin
 *    fallback is also bound to that exact origin: as soon as the ingress
 *    guard no longer proves it (address changed, proof lost, address gone)
 *    the grant is revoked, never renewed.
 *
 * Reachability (design item 4): the host's relay URL must be reachable FROM
 * the box. An explicit `AGENTPROTO_PARENT_RELAY_URL` wins; otherwise PARENT
 * messaging may reuse the daemon's designated public origin (env
 * `AGENTPROTO_PUBLIC_URL`, config `ingress.publicUrl`, or the active ingress
 * tunnel) only when it is stable AND proven by the ingress guard to reach
 * this daemon alone - the same proof the sentinel webhook path requires.
 * The CREDENTIAL relay is never enabled by that fallback: it requires the
 * explicit `AGENTPROTO_PARENT_RELAY_URL` opt-in. When no usable relay URL is
 * configured the host forwards NO remote parent, and the box's
 * `message_parent` keeps today's clear "no recorded parent" error.
 *
 * The same grant also carries the CREDENTIAL RELAY (`credential-relay.ts`):
 * a box orchestrator spawned by the host operator has no parent session, so
 * its grant has no `parentSessionId` (and `message_parent` rightly answers
 * `relay_no_parent`), but it can carry a `profileRefs` allowlist that lets
 * its nested spawns bill those host profiles.
 */

import { agentprotoHome } from "../agentproto-home.js"
import { createHash, randomBytes } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { DELIVERY_LEDGER_FILE, appendLedgerLine } from "@agentproto/delivery/ledger-writer"
import { type LedgerLine, type LedgerOutcome, type Level, shadowDeliveryGrant } from "@agentproto/delivery"
import { getSentinelIngress, publicUrlFromEnv, resolveSentinelPublicUrl } from "@agentproto/sentinel"
import { decide, type Decision } from "../permissions/permissions.js"
import {
  createSessionMessage,
  messageFrom,
  type MessageKind,
  type MessageUrgency,
  type SessionMessage,
} from "../messaging/session-message.js"

/** The remote-parent block a host forwards into a box at spawn time. */
export interface RemoteParent {
  /** The HOST-side parent session id (the box registry never holds this row). */
  sessionId: string
  /** The host daemon's relay base URL (reachable FROM the box). */
  url: string
  /** Short-lived, single-session-scoped relay token. */
  token: string
}

/** The credential-relay block a host forwards into a box next to (or instead
 *  of) a {@link RemoteParent}: where a box-side nested spawn asks the HOST to
 *  resolve a profile the host owns. Same token as the parent relay's grant. */
export interface CredentialRelay {
  /** The host daemon's relay base URL (reachable FROM the box). */
  url: string
  /** Short-lived, single-session-scoped relay token. */
  token: string
}

/** What the box sends to the host's relay endpoint. The RECIPIENT is never
 *  in here - the host resolves it from the token. */
export interface ParentRelayPayload {
  message: string
  kind: MessageKind
  urgency: MessageUrgency
  replyTo?: string
}

/** The host-side record a relay token stands for.
 *
 *  The host never keeps the RAW token: it stores (in memory and on disk) only
 *  its SHA-256 hash, so a leaked grants file cannot be replayed against the
 *  relay route. The raw token exists only in the mint result (forwarded once
 *  into the box) and in the box's own memory. */
export interface ParentRelayGrant {
  /** SHA-256 (hex) of the relay token - see {@link hashParentRelayToken}. */
  tokenHash: string
  /** The host-side parent session the report is delivered to. Absent for a
   *  box session the host OPERATOR spawned (no parent session): such a grant
   *  can only be used for the credential relay. */
  parentSessionId?: string
  /** The host-side proxy row of the BOX session (the attested sender). */
  boxSessionId: string
  /** Auth profile ids a box-side nested spawn may bill through this grant
   *  (the box session's own profile, the operator's shared profiles and an
   *  explicit `access.delegateProfileRefs` allowlist, snapshotted at the
   *  host spawn). Names only, never a credential. Absent or empty ⇒ the
   *  grant cannot be used for the credential relay. */
  profileRefs?: string[]
  /** The public origin whose ingress proof authorized this grant, present
   *  only when the relay URL came from the daemon's public-origin fallback
   *  (never for the explicit `AGENTPROTO_PARENT_RELAY_URL` opt-in). While
   *  set, the grant is valid only while that exact origin is still proven
   *  by the ingress guard; a changed, lost or expired proof revokes it. */
  publicOrigin?: string
  /** How the relay URL was authorized. `"public-origin"` means the grant is
   *  bound to `publicOrigin` and the ingress proof. `"explicit-env"` means
   *  the operator opted in via `AGENTPROTO_PARENT_RELAY_URL` (no ingress
   *  proof binding). Absent only on grants persisted before this field
   *  existed (pre-upgrade / pre-#4405): those cannot be attributed to an
   *  explicit opt-in and are revoked at the first definitive ingress verdict
   *  (fail closed) rather than left unbound. */
  originBinding?: "public-origin" | "explicit-env"
  expiresAt: number
  /** The grant's own lifetime - reused to SLIDE the expiry on every
   *  successful relay use (see `slideParentRelayGrant`). */
  ttlMs: number
}

/** Header carrying the relay token on the box → host POST. */
export const PARENT_RELAY_TOKEN_HEADER = "x-agentproto-parent-relay"

/** The host's relay route. */
export const PARENT_RELAY_PATH = "/relay/parent-message"

/** Default token lifetime: one hour (a box session's parent report window).
 *
 *  The lifetime SLIDES: every successful relay use pushes the expiry out by
 *  one more TTL, so a box session that keeps reporting is never cut off
 *  mid-flight, while a silent box session still expires (and its grant is
 *  pruned) an hour after its last report. */
export const PARENT_RELAY_TTL_MS = 60 * 60 * 1000

/** How often expired grants are swept out of the in-memory map (the sweep
 *  timer is unref'd, so it never keeps a daemon alive). */
export const PARENT_RELAY_PRUNE_INTERVAL_MS = 60_000

/** Default timeout for the box → host relay POST, so an unreachable host can
 *  never block `message_parent` forever. */
export const PARENT_RELAY_TIMEOUT_MS = 15_000

/** Env var naming the host relay base URL (operator-provided reachability). */
export const PARENT_RELAY_URL_ENV = "AGENTPROTO_PARENT_RELAY_URL"

/** File (under the daemon's state dir) holding the host-side grants, so a
 *  host daemon restart does not turn every live box's relay into
 *  `relay_token_unknown`. Holds HASHES only (never a raw token), mode 0600. */
export const PARENT_RELAY_GRANTS_FILE = "parent-relay-grants.json"

function urgencyLevel(urgency: MessageUrgency): Level {
  if (urgency === "fyi") return 1
  if (urgency === "next-turn") return 2
  return 3
}

function outcomeOf(result: { queued: boolean; delivered?: { via: string } | null; refused?: "inbox-full" }): LedgerOutcome {
  if (result.refused !== undefined) return "dropped"
  if (result.queued) return "queued"
  return result.delivered?.via === "inbox" ? "inbox" : "delivered"
}

/** Host-side grants, keyed by the token HASH (never by the raw token). */
const grants = new Map<string, ParentRelayGrant>()

/** Grants loaded from disk that predate the `publicOrigin` binding (no
 *  `publicOrigin` field). We cannot tell a legacy explicit
 *  `AGENTPROTO_PARENT_RELAY_URL` opt-in from a legacy proven-public-origin
 *  fallback grant from the stored data alone, so these are kept only until
 *  the first DEFINITIVE ingress verdict after upgrade: at that point they
 *  are revoked (fail closed) rather than left unbound forever. "Unready"
 *  (proof not yet computed) is NOT a definitive verdict and never revokes
 *  them. Runtime-only; never persisted. */
const legacyUnboundGrantHashes = new Set<string>()

/** SHA-256 (hex) of a relay token: the only form the host keeps. */
export function hashParentRelayToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex")
}

/** Liveness of a session row as the attached registry sees it: `live`
 *  (running/starting), `dead` (a terminal row) or `unknown` (no such row in
 *  this registry - e.g. not restored yet, or another daemon's). */
export type ParentRelayLiveness = "live" | "dead" | "unknown"

interface ParentRelayStore {
  path: string
  liveness?: (sessionId: string) => ParentRelayLiveness
}

let store: ParentRelayStore | undefined

function isGrantShape(v: unknown): v is ParentRelayGrant {
  if (!v || typeof v !== "object") return false
  const g = v as Record<string, unknown>
  return (
    typeof g.tokenHash === "string" &&
    /^[0-9a-f]{64}$/.test(g.tokenHash) &&
    (g.parentSessionId === undefined || typeof g.parentSessionId === "string") &&
    (g.profileRefs === undefined ||
      (Array.isArray(g.profileRefs) && g.profileRefs.every(r => typeof r === "string"))) &&
    (g.publicOrigin === undefined || typeof g.publicOrigin === "string") &&
    (g.originBinding === undefined || g.originBinding === "public-origin" || g.originBinding === "explicit-env") &&
    typeof g.boxSessionId === "string" &&
    typeof g.expiresAt === "number" &&
    typeof g.ttlMs === "number"
  )
}

/** Write the grants (hashes only) to the attached store, atomically and
 *  owner-only. Best-effort: a failed write never breaks a relay (the
 *  in-memory map stays authoritative for this process). */
function persistGrants(): void {
  if (!store) return
  const path = store.path
  try {
    mkdirSync(dirname(path), { recursive: true })
    const tmp = `${path}.${process.pid}.tmp`
    const body = JSON.stringify({ version: 1, grants: Array.from(grants.values()) }, null, 2)
    writeFileSync(tmp, body, { mode: 0o600 })
    renameSync(tmp, path)
  } catch (err) {
    console.warn(
      `[parent-relay] could not persist the relay grants to ${path}: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

/** Load the grants persisted at `path` into the in-memory map (expired and
 *  malformed entries are dropped). Merges: a grant already in memory wins.
 *
 *  Discriminator (`originBinding`): grants minted by this version carry an
 *  explicit `originBinding` ("public-origin" or "explicit-env"), so an
 *  explicit-env grant reloaded from disk is recognized and never revoked by
 *  ingress proof changes. A grant persisted before this field existed has no
 *  `originBinding`; if it also has no `publicOrigin` it may be a pre-#4405
 *  fallback grant OR a pre-#4405/#4405 explicit-env grant and the stored data
 *  cannot tell them apart. We mark that ambiguous case as legacy-unbound so
 *  the first DEFINITIVE ingress verdict after upgrade can revoke it (fail
 *  closed) instead of leaving a pre-#4405 fallback grant unbound. "Unready"
 *  is not definitive and keeps it. A #4405-era fallback grant is not
 *  ambiguous because it carries `publicOrigin`. */
function loadGrants(path: string, nowMs: number): void {
  let raw: string
  try {
    raw = readFileSync(path, "utf8")
  } catch {
    return
  }
  try {
    const parsed = JSON.parse(raw) as { grants?: unknown }
    const list = Array.isArray(parsed.grants) ? parsed.grants : []
    for (const g of list) {
      if (!isGrantShape(g) || g.expiresAt <= nowMs) continue
      if (!grants.has(g.tokenHash)) {
        grants.set(g.tokenHash, {
          tokenHash: g.tokenHash,
          ...(g.parentSessionId !== undefined ? { parentSessionId: g.parentSessionId } : {}),
          ...(g.profileRefs !== undefined ? { profileRefs: g.profileRefs } : {}),
          ...(g.publicOrigin !== undefined ? { publicOrigin: g.publicOrigin } : {}),
          ...(g.originBinding !== undefined ? { originBinding: g.originBinding } : {}),
          boxSessionId: g.boxSessionId,
          expiresAt: g.expiresAt,
          ttlMs: g.ttlMs,
        })
        // Ambiguous legacy grant: no discriminator and no publicOrigin. A
        // #4405-era fallback grant carries publicOrigin; a grant minted by
        // this version carries originBinding. Only the truly ambiguous
        // pre-discriminator, no-publicOrigin records fall through here.
        if (g.originBinding === undefined && g.publicOrigin === undefined) {
          legacyUnboundGrantHashes.add(g.tokenHash)
        }
      }
    }
  } catch {
    // A corrupt file is ignored (and rewritten on the next mutation).
  }
}

/** HOST: attach the grant store to a state dir (the sessions registry's own,
 *  see `createSessionsRegistry`) and reload the grants it persisted, so live
 *  box sessions keep reporting across a host daemon restart. `liveness`
 *  lets the periodic sweep RENEW a grant while both its sessions are live
 *  and REVOKE it once either is dead. Returns a detach function (a no-op once
 *  another store was attached). */
export function attachParentRelayStore(opts: {
  dir: string
  liveness?: (sessionId: string) => ParentRelayLiveness
  nowMs?: number
}): () => void {
  const path = join(opts.dir, PARENT_RELAY_GRANTS_FILE)
  loadGrants(path, opts.nowMs ?? Date.now())
  const attached: ParentRelayStore = { path, ...(opts.liveness ? { liveness: opts.liveness } : {}) }
  store = attached
  if (grants.size > 0) {
    persistGrants()
    ensurePruneTimer()
  }
  return () => {
    if (store === attached) store = undefined
  }
}

/** The BOX side's outgoing relay tokens, keyed by the box session id.
 *
 *  The token is a SECRET: it authenticates the box against the host's relay
 *  endpoint. It therefore never lands on a descriptor (and never on disk -
 *  see `sessions.ts`'s snapshot rows): it lives in this in-memory map only,
 *  so a daemon restart loses it (and `message_parent` then fails with a
 *  clear "relay token lost after restart" rather than silently sending an
 *  unauthenticated report). */
const relayTokensBySession = new Map<string, string>()

/** Remember the relay token a session was spawned with (in memory only). */
export function rememberRelayToken(sessionId: string, token: string): void {
  if (!sessionId || !token) return
  relayTokensBySession.set(sessionId, token)
}

/** The relay token a session was spawned with, or `undefined` when the
 *  session has none (never spawned with a remote parent, or the daemon
 *  restarted and lost the in-memory token). */
export function relayTokenForSession(sessionId: string): string | undefined {
  return relayTokensBySession.get(sessionId)
}

/** Forget a session's outgoing relay token (e.g. when the session ends). */
export function forgetRelayToken(sessionId: string): void {
  relayTokensBySession.delete(sessionId)
}

/** Test seam: drop every remembered outgoing token. */
export function clearRelayTokens(): void {
  relayTokensBySession.clear()
}

/** The BOX side's credential relays (url + token), keyed by the box session
 *  id. Memory only, exactly like {@link relayTokensBySession}: the token is a
 *  secret, so it never lands on a descriptor or on disk, and a restarted box
 *  daemon loses it (a nested spawn then fails with the clear "no auth
 *  profile" error naming `sandbox.reuse`). */
const credentialRelaysBySession = new Map<string, CredentialRelay>()

/** Remember the credential relay a box session was spawned with. */
export function rememberCredentialRelay(sessionId: string, relay: CredentialRelay): void {
  if (!sessionId || !relay.token || !relay.url) return
  credentialRelaysBySession.set(sessionId, { url: relay.url, token: relay.token })
}

/** The credential relay a box session was spawned with, if any. */
export function credentialRelayForSession(sessionId: string): CredentialRelay | undefined {
  return credentialRelaysBySession.get(sessionId)
}

/** Forget a session's credential relay (when the session ends). */
export function forgetCredentialRelay(sessionId: string): void {
  credentialRelaysBySession.delete(sessionId)
}

/** Test seam: drop every remembered credential relay. */
export function clearCredentialRelays(): void {
  credentialRelaysBySession.clear()
}

/** Is a URL hostname loopback (where plain http never leaves the machine)? */
function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "")
  return host === "localhost" || host === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
}

/** Validate and normalize a relay base URL. Rejects credentials,
 *  queries/fragments, non-http(s) schemes, and plain http outside loopback
 *  (the relay token must never travel in clear text). Public-origin
 *  fallbacks must be bare origins; the explicit relay env may keep a base
 *  path prefix (e.g. `https://host.example/agentproto`). */
function normalizeRelayUrl(raw: string | undefined, opts?: { allowPath?: boolean }): string | undefined {
  if (typeof raw !== "string") return undefined
  const candidate = raw.trim()
  if (!candidate) return undefined
  try {
    const url = new URL(candidate)
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined
    if (url.protocol === "http:" && !isLoopbackHostname(url.hostname)) return undefined
    if (url.username || url.password || url.search || url.hash) return undefined
    if (url.pathname !== "/" && url.pathname !== "" && !opts?.allowPath) return undefined
    const path = url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "")
    return `${url.origin}${path}`
  } catch {
    return undefined
  }
}

/** The explicit operator opt-in (`AGENTPROTO_PARENT_RELAY_URL`), validated
 *  to a secure base URL. This is the ONLY switch that enables the
 *  credential relay and the only URL accepted without ingress proof. */
function explicitParentRelayUrlFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return normalizeRelayUrl(env[PARENT_RELAY_URL_ENV], { allowPath: true })
}

/** The configured host relay base URL from env, or `undefined` when no
 *  relay env is set. An explicit `AGENTPROTO_PARENT_RELAY_URL` wins, then
 *  the daemon's public origin env (`AGENTPROTO_PUBLIC_URL` /
 *  `AGENTPROTO_PUBLIC_HTTP_ORIGIN`, validated/normalized by the sentinel
 *  public-URL resolver); a tunnel or config `ingress.publicUrl` is resolved
 *  by {@link resolveParentRelayUrl} via the shared public-URL resolver. */
export function parentRelayUrlFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return explicitParentRelayUrlFromEnv(env) ?? normalizeRelayUrl(publicUrlFromEnv(env)?.url)
}

/**
 * Ingress proof verdict for a public origin.
 * - `proven`: the ingress guard definitively proved this exact origin reaches
 *   this daemon alone.
 * - `unproven`: a definitive negative (unproven/conflict, or proven for a
 *   different origin), or no ingress view is wired at all (tests/embedders
 *   fail closed).
 * - `unready`: the ingress guard exists but has not computed a proof yet
 *   (e.g. daemon restart before the first refresh). NOT a definitive verdict:
 *   callers must fail closed on delivery/renewal but MUST NOT revoke the grant.
 */
type AddressProof = "proven" | "unproven" | "unready"

function publicOriginProof(origin: string): AddressProof {
  const view = getSentinelIngress()
  if (!view) return "unproven" // no view wired (tests/embedders) => definitive negative
  const status = view.status()
  if (status.state === "unready") return "unready"
  if (status.state === "proven" && status.origin === origin) return "proven"
  return "unproven" // conflict, unproven, or proven for a different origin
}

/** The current ingress proof verdict, independent of any origin. Used to
 *  decide how to treat legacy unbound grants (which carry no origin). */
function currentIngressProof(): AddressProof {
  const view = getSentinelIngress()
  if (!view) return "unproven"
  const status = view.status()
  if (status.state === "unready") return "unready"
  // "proven" or a definitive negative ("unproven"/"conflict") both count as
  // a definitive verdict for the legacy-unbound migration decision.
  return status.state === "proven" ? "proven" : "unproven"
}

/** Resolve the relay base URL AND whether its authority depends on the
 *  ingress proof: the explicit env opt-in wins (no proof binding);
 *  otherwise only a stable, ingress-proven designated public origin of the
 *  daemon's own process may be used, and the grant is bound to that exact
 *  origin. The process-global resolver/ingress view is never consulted for
 *  a custom env (tests, embedded hosts). */
function resolveParentRelayTarget(
  env: NodeJS.ProcessEnv = process.env,
): { url: string; publicOrigin?: string } | undefined {
  const explicit = explicitParentRelayUrlFromEnv(env)
  if (explicit) return { url: explicit }
  // Only the daemon's own process may borrow the process-global public-URL
  // resolver and ingress proof; a custom env is explicit-env-only.
  if (env !== process.env) return undefined
  const pub = resolveSentinelPublicUrl()
  if (!pub || !pub.stable) return undefined
  const url = normalizeRelayUrl(pub.url)
  // Only a definitively PROVEN origin may mint a fallback grant. "Unready"
  // (proof not computed yet) is not enough to authorize a new grant.
  if (!url || publicOriginProof(url) !== "proven") return undefined
  return { url, publicOrigin: url }
}

function resolveParentRelayUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return resolveParentRelayTarget(env)?.url
}

/**
 * Proof state of a grant's address binding.
 * - `proven`: may be delivered and renewed.
 * - `unproven`: definitive negative; the grant must be revoked.
 * - `unready`: proof not computed yet; fail closed for delivery/renewal but
 *   KEEP the grant (do not revoke). Normal expiry pruning still applies.
 */
function grantAddressProofState(grant: ParentRelayGrant): AddressProof {
  // Explicit opt-in grants never depend on ingress proof, even across restart.
  if (grant.originBinding === "explicit-env") return "proven"
  if (grant.publicOrigin !== undefined) return publicOriginProof(grant.publicOrigin)
  // No publicOrigin and no explicit-env binding: a legacy grant loaded from
  // disk before the binding discriminator existed. It may be a pre-#4405
  // fallback grant or a pre-discriminator explicit-env grant; the stored data
  // cannot tell them apart. Keep it during unready, but revoke at the first
  // definitive verdict (fail closed) rather than leaving it unbound.
  if (legacyUnboundGrantHashes.has(grant.tokenHash)) {
    const verdict = currentIngressProof()
    if (verdict === "unready") return "unready"
    // Definitive verdict (proven or unproven/conflict): cannot attribute to an
    // explicit opt-in, so revoke rather than guess/bind.
    return "unproven"
  }
  // Defensive: no origin, no legacy mark => treat as explicit-env-shaped.
  return "proven"
}

/** Drop every grant whose expiry has passed. Called on each mint and on a
 *  slow unref'd sweep, so an abandoned box session's grant does not linger
 *  in memory forever. */
export function pruneExpiredParentRelayGrants(nowMs: number = Date.now()): number {
  let dropped = 0
  for (const [hash, grant] of grants) {
    if (grant.expiresAt <= nowMs) {
      grants.delete(hash)
      legacyUnboundGrantHashes.delete(hash)
      dropped++
    }
  }
  if (dropped > 0) persistGrants()
  return dropped
}

/** The periodic grant sweep: drops expired grants, REVOKES a grant once its
 *  box session or its parent session is dead (a terminal row in the attached
 *  registry), and RENEWS a grant while BOTH sessions are live - so a box
 *  session that runs (silently) longer than one TTL keeps its relay, while a
 *  grant whose sessions are gone still dies. Renewal happens once less than
 *  half the TTL is left, so a live grant is rewritten at most twice per TTL.
 *
 *  Address proof: a DEFINITIVE negative revokes the grant (and it is never
 *  renewed). An "unready" proof (not computed yet) fails closed: the grant is
 *  NOT revoked and NOT renewed, but normal expiry pruning still applies - so a
 *  grant that stays unready past its expiry is pruned like any other. */
export function sweepParentRelayGrants(nowMs: number = Date.now()): {
  pruned: number
  revoked: number
  renewed: number
} {
  let pruned = 0
  let revoked = 0
  let renewed = 0
  const liveness = store?.liveness
  for (const [hash, grant] of grants) {
    if (grant.expiresAt <= nowMs) {
      grants.delete(hash)
      legacyUnboundGrantHashes.delete(hash)
      pruned++
      continue
    }
    // The address proof is checked even with no liveness probe wired.
    const proof = grantAddressProofState(grant)
    if (proof === "unproven") {
      grants.delete(hash)
      legacyUnboundGrantHashes.delete(hash)
      revoked++
      continue
    }
    if (proof === "unready") {
      // Fail closed (no renewal, and deliveries are refused by resolve) but
      // keep the grant. Normal expiry pruning above still applies. Liveness
      // revocation is independent of ingress proof: a dead session's grant can
      // be dropped even while the address proof is still being computed.
      if (liveness) {
        const parent = grant.parentSessionId !== undefined ? liveness(grant.parentSessionId) : "live"
        const box = liveness(grant.boxSessionId)
        if (parent === "dead" || box === "dead") {
          grants.delete(hash)
          legacyUnboundGrantHashes.delete(hash)
          revoked++
          continue
        }
      }
      continue
    }
    if (!liveness) continue
    // A grant with no parent session (the host operator spawned the box
    // session) has nobody to outlive: only the box session's liveness counts.
    const parent = grant.parentSessionId !== undefined ? liveness(grant.parentSessionId) : "live"
    const box = liveness(grant.boxSessionId)
    if (parent === "dead" || box === "dead") {
      grants.delete(hash)
      legacyUnboundGrantHashes.delete(hash)
      revoked++
      continue
    }
    if (parent === "live" && box === "live" && grant.expiresAt - nowMs < grant.ttlMs / 2) {
      grant.expiresAt = nowMs + grant.ttlMs
      renewed++
    }
  }
  if (pruned + revoked + renewed > 0) persistGrants()
  return { pruned, revoked, renewed }
}

let pruneTimer: NodeJS.Timeout | undefined

/** Start the (unref'd) expiry sweep. Never keeps the process alive; started
 *  lazily on the first mint so a daemon that never relays pays nothing. */
function ensurePruneTimer(): void {
  if (pruneTimer) return
  pruneTimer = setInterval(() => {
    sweepParentRelayGrants()
  }, PARENT_RELAY_PRUNE_INTERVAL_MS)
  pruneTimer.unref?.()
}

/** Mint a relay grant for one box session and return the raw token + the
 *  relay URL. `parentSessionId` is absent when the host operator spawned the
 *  box session; `profileRefs` is the credential-relay allowlist. */
export function mintBoxRelayGrant(input: {
  parentSessionId?: string
  boxSessionId: string
  url: string
  publicOrigin?: string
  profileRefs?: readonly string[]
  ttlMs?: number
  nowMs?: number
}): CredentialRelay {
  const now = input.nowMs ?? Date.now()
  // Sweep the dead ones first: a mint is the natural moment to notice that
  // an earlier box session's grant is stale.
  pruneExpiredParentRelayGrants(now)
  ensurePruneTimer()
  const token = randomBytes(24).toString("hex")
  const ttlMs = input.ttlMs ?? PARENT_RELAY_TTL_MS
  const tokenHash = hashParentRelayToken(token)
  const profileRefs = [...new Set((input.profileRefs ?? []).filter(ref => ref !== ""))]
  const originBinding: "public-origin" | "explicit-env" =
    input.publicOrigin !== undefined ? "public-origin" : "explicit-env"
  grants.set(tokenHash, {
    tokenHash,
    ...(input.parentSessionId !== undefined ? { parentSessionId: input.parentSessionId } : {}),
    ...(profileRefs.length > 0 ? { profileRefs } : {}),
    ...(input.publicOrigin !== undefined ? { publicOrigin: input.publicOrigin } : {}),
    originBinding,
    boxSessionId: input.boxSessionId,
    expiresAt: now + ttlMs,
    ttlMs,
  })
  persistGrants()
  return { url: input.url.replace(/\/+$/, ""), token }
}

/** Mint a relay token for one (parent, box-session) pair and return the
 *  remote-parent block to forward into the box. */
export function mintParentRelayGrant(input: {
  parentSessionId: string
  boxSessionId: string
  url: string
  publicOrigin?: string
  ttlMs?: number
  nowMs?: number
}): RemoteParent {
  const { url, token } = mintBoxRelayGrant(input)
  return { sessionId: input.parentSessionId, url, token }
}

/** Resolve a relay token to its grant, or `undefined` when the token is
 *  unknown, expired, or its address proof is not currently usable. Never
 *  throws - a bad token is a refusal, not a crash.
 *
 *  A definitive negative proof revokes the grant. An "unready" proof (ingress
 *  guard not computed yet, e.g. right after a daemon restart) fails closed for
 *  delivery but KEEPS the grant so it works again once the address is
 *  re-proven. */
export function resolveParentRelayGrant(
  token: string | undefined,
  nowMs: number = Date.now(),
): ParentRelayGrant | undefined {
  if (!token) return undefined
  const hash = hashParentRelayToken(token)
  const grant = grants.get(hash)
  if (!grant) return undefined
  if (grant.expiresAt <= nowMs) {
    grants.delete(hash)
    legacyUnboundGrantHashes.delete(hash)
    persistGrants()
    return undefined
  }
  const proof = grantAddressProofState(grant)
  if (proof === "unproven") {
    grants.delete(hash)
    legacyUnboundGrantHashes.delete(hash)
    persistGrants()
    return undefined
  }
  if (proof === "unready") {
    // Fail closed (refuse delivery) but keep the grant: the proof is not
    // computed yet, so we must not destroy a relay that may become valid
    // again once the ingress guard settles.
    return undefined
  }
  return grant
}

/** Revoke every grant whose address binding is DEFINITIVELY no longer proven
 *  by the ingress guard (address changed, proof expired/lost, no address at
 *  all, or a legacy unbound grant meeting its first definitive verdict).
 *  Called when the ingress verdict changes and by the periodic sweep;
 *  resolve/deliver also enforce it on every use.
 *
 *  "Unready" (proof not yet computed, e.g. daemon restart before the first
 *  refresh) is NOT a definitive verdict: grants are kept so a live relay
 *  survives the restart window. Deliveries/renewals still fail closed while
 *  unready. Returns the count revoked. */
export function revokeParentRelayGrantsForUnprovenAddress(): number {
  let revoked = 0
  for (const [hash, grant] of grants) {
    if (grantAddressProofState(grant) === "unproven") {
      grants.delete(hash)
      legacyUnboundGrantHashes.delete(hash)
      revoked++
    }
  }
  if (revoked > 0) persistGrants()
  return revoked
}

/** Forget a grant by its raw token (e.g. when the box boot fails). */
export function revokeParentRelayGrant(token: string): void {
  const hash = hashParentRelayToken(token)
  if (grants.delete(hash)) {
    legacyUnboundGrantHashes.delete(hash)
    persistGrants()
  }
}

/** Forget every grant one session takes part in - as the BOX session or as
 *  the PARENT. Called when that session ends or is archived/forgotten: a box
 *  session that is gone must never report up again (even with a token it
 *  kept), and a parent that is gone has nobody left to receive. */
export function revokeParentRelayGrantsForSession(sessionId: string): number {
  let revoked = 0
  for (const [hash, grant] of grants) {
    if (grant.boxSessionId === sessionId || grant.parentSessionId === sessionId) {
      grants.delete(hash)
      legacyUnboundGrantHashes.delete(hash)
      revoked++
    }
  }
  if (revoked > 0) persistGrants()
  return revoked
}

/** HOST: mint the grant for a box session that has a host-side parent and
 *  return the remote-parent block to forward into the box's `agent_start`,
 *  or `undefined` when no relay URL is configured (nothing is forwarded and
 *  the box keeps the clear "no recorded parent" error). Shared by the
 *  spawn boot and both restart paths (live-box re-attach and fresh box). */
export function mintRemoteParentForBox(
  parentRelay: { parentSessionId: string; boxSessionId: string } | undefined,
  env: NodeJS.ProcessEnv = process.env,
): RemoteParent | undefined {
  if (!parentRelay) return undefined
  const target = resolveParentRelayTarget(env)
  if (!target) return undefined
  return mintParentRelayGrant({
    ...parentRelay,
    url: target.url,
    ...(target.publicOrigin !== undefined ? { publicOrigin: target.publicOrigin } : {}),
  })
}

/** HOST: mint ONE grant for a box session and return what to forward into
 *  the box's `agent_start`: a remote parent when the session has a host-side
 *  parent, and a credential relay when the host delegated profiles to it.
 *  `undefined` when there is nothing to relay or no relay URL is configured
 *  (the box then keeps today's behaviour: "no recorded parent" and "no auth
 *  profile" errors). */
export function mintRelayForBox(
  relay:
    | { parentSessionId?: string; boxSessionId: string; profileRefs?: readonly string[] }
    | undefined,
  env: NodeJS.ProcessEnv = process.env,
): { remoteParent?: RemoteParent; credentialRelay?: CredentialRelay; token: string } | undefined {
  if (!relay) return undefined
  const parentSessionId = relay.parentSessionId
  const delegates = (relay.profileRefs ?? []).some(ref => ref !== "")
  if (parentSessionId === undefined && !delegates) return undefined

  // Parent messaging may use the proven public-origin fallback; the
  // credential relay stays OFF unless the operator explicitly opted in via
  // AGENTPROTO_PARENT_RELAY_URL.
  const parentTarget = parentSessionId !== undefined ? resolveParentRelayTarget(env) : undefined
  const parentUrl = parentTarget?.url
  const credentialUrl = delegates ? explicitParentRelayUrlFromEnv(env) : undefined
  const url = parentUrl ?? credentialUrl
  if (!url) return undefined
  const includeCredential = delegates && credentialUrl !== undefined
  const minted = mintBoxRelayGrant({
    ...(parentSessionId !== undefined ? { parentSessionId } : {}),
    boxSessionId: relay.boxSessionId,
    url,
    // Bind the grant to the exact public origin whose proof authorized it
    // (only the proven fallback; the explicit env opt-in is unbound).
    ...(parentTarget?.publicOrigin !== undefined ? { publicOrigin: parentTarget.publicOrigin } : {}),
    // Only stamp the allowlist on a grant the operator opted into; a
    // parent-only fallback grant must not authorize credential reads.
    ...(includeCredential ? { profileRefs: relay.profileRefs } : {}),
  })
  return {
    token: minted.token,
    ...(parentSessionId !== undefined && parentUrl
      ? { remoteParent: { sessionId: parentSessionId, url: parentUrl, token: minted.token } }
      : {}),
    ...(includeCredential ? { credentialRelay: minted } : {}),
  }
}

/** SLIDE the grant's expiry forward by its own TTL: every SUCCESSFUL relay
 *  use buys the session one more TTL, so a live box session that keeps
 *  reporting is never cut off at the original deadline, while a silent one
 *  still expires (and is pruned) an hour after its last report. */
export function slideParentRelayGrant(
  grant: ParentRelayGrant,
  nowMs: number = Date.now(),
): ParentRelayGrant {
  grant.expiresAt = nowMs + grant.ttlMs
  persistGrants()
  return grant
}

/** Test seam: drop every minted grant (and detach any store). */
export function clearParentRelayGrants(): void {
  grants.clear()
  legacyUnboundGrantHashes.clear()
  store = undefined
  if (pruneTimer) {
    clearInterval(pruneTimer)
    pruneTimer = undefined
  }
}

/** The minimal registry surface the relay needs (kept structural so this
 *  module stays free of a runtime dependency on `sessions.ts`). */
export interface ParentRelayRegistry {
  get(id: string):
    | {
        id: string
        parentSessionId?: string
        status: string
        label?: string
        role?: string
        adapterSlug?: string
      }
    | undefined
  sendMessage(
    envelope: SessionMessage,
    opts: { source: string; origin: string; allowInterrupt: boolean; decision?: Decision },
  ): Promise<{
    messageId: string
    queued: boolean
    urgencyApplied: MessageUrgency
    delivered?: { via: string } | null
    /** Set when the registry could not take the message at all (the parent's
     *  inbox is full): nothing was delivered, so the box must not be told the
     *  report arrived. */
    refused?: "inbox-full"
  }>
}

export type ParentRelayDelivery =
  | "waited"
  | "steered"
  | "interrupted"
  | "enqueued"
  | "queued-next-turn"
  | "inbox"

export type ParentRelayResult =
  | { ok: true; messageId: string; delivery: ParentRelayDelivery; urgencyApplied: MessageUrgency }
  | { ok: false; code: string; message: string }

/** BOX side: POST the report to the host's relay endpoint. */
export async function postParentRelayMessage(
  remote: RemoteParent,
  payload: ParentRelayPayload,
  opts?: { fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<ParentRelayResult> {
  const doFetch = opts?.fetchImpl ?? fetch
  const url = `${remote.url.replace(/\/+$/, "")}${PARENT_RELAY_PATH}`
  try {
    const res = await doFetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [PARENT_RELAY_TOKEN_HEADER]: remote.token,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(opts?.timeoutMs ?? PARENT_RELAY_TIMEOUT_MS),
    })
    const body = (await res.json().catch(() => undefined)) as
      | {
          ok?: boolean
          messageId?: string
          delivery?: string
          urgencyApplied?: string
          error?: string
          message?: string
        }
      | undefined
    if (!res.ok || !body?.ok) {
      return {
        ok: false,
        code: body?.error ?? `relay_http_${res.status}`,
        message: body?.message ?? `the host relay answered ${res.status}`,
      }
    }
    return {
      ok: true,
      messageId: body.messageId ?? "",
      delivery: (body.delivery as ParentRelayDelivery) ?? "enqueued",
      urgencyApplied: (body.urgencyApplied as MessageUrgency) ?? payload.urgency,
    }
  } catch (err) {
    return {
      ok: false,
      code: "relay_unreachable",
      message: err instanceof Error ? err.message : String(err),
    }
  }
}

/** HOST side: authenticate a relayed report and deliver it to the parent the
 *  token names - through the ordinary `registry.sendMessage` path, so the
 *  parent sees a normal `session-message` (same kind/urgency semantics). */
export async function deliverParentRelayMessage(input: {
  token: string | undefined
  payload: ParentRelayPayload
  registry: ParentRelayRegistry
  allowInterrupt?: boolean
  nowMs?: number
  /** Append-only delivery ledger (tests). Default
   *  `<agentprotoHome()>/delivery-ledger.jsonl`. */
  ledgerPath?: string
}): Promise<ParentRelayResult> {
  const grant = resolveParentRelayGrant(input.token, input.nowMs)
  if (!grant) {
    return {
      ok: false,
      code: "relay_token_unknown",
      message: "the relay token is unknown or expired",
    }
  }
  const parentId = grant.parentSessionId
  if (parentId === undefined) {
    return {
      ok: false,
      code: "relay_no_parent",
      message: "this relay grant has no parent session (the host operator spawned the box session)",
    }
  }
  const parent = input.registry.get(parentId)
  if (!parent) {
    return {
      ok: false,
      code: "relay_parent_missing",
      message: `parent session "${parentId}" no longer exists`,
    }
  }
  if (parent.status !== "running" && parent.status !== "starting") {
    return {
      ok: false,
      code: "relay_parent_not_running",
      message: `parent session "${parentId}" is not running (status: ${parent.status})`,
    }
  }
  // The sender is the HOST-side proxy row of the box session - the row the
  // host already parented under `parentId`. The payload never names a
  // sender: the host attests it.
  const boxRow = input.registry.get(grant.boxSessionId)
  // Same ACL as every other messaging entry point (permissions.ts). The
  // relay grant, not the tree, is what proves the `child` relation: the
  // box session may have no host row at all.
  const principal = {
    kind: "relay",
    boxSessionId: grant.boxSessionId,
    parentSessionId: parentId,
  } as const
  const resource = { kind: "session", session: parent } as const
  const policy = { messaging: { agentInterrupt: input.allowInterrupt === true ? "allow" : "deny" } } as const
  const decision = decide(principal, "session.message", resource, policy)
  if (!decision.allow || !decision.relation) {
    return { ok: false, code: "relay_forbidden", message: decision.reason }
  }
  const interruptDecision = decide(principal, "session.message.interrupt", resource, policy)
  const envelope = createSessionMessage({
    to: parentId,
    from: messageFrom(boxRow ?? { id: grant.boxSessionId }, decision.relation),
    text: input.payload.message,
    kind: input.payload.kind,
    urgency: input.payload.urgency,
    ...(input.payload.replyTo ? { replyTo: input.payload.replyTo } : {}),
  })
  const provenance = `child:${grant.boxSessionId}`
  const ledgerPath = input.ledgerPath ?? join(agentprotoHome(), DELIVERY_LEDGER_FILE)
  const writeLedger = (outcome: LedgerOutcome): void => {
    const line: LedgerLine = {
      ts: new Date().toISOString(),
      producer: "message",
      subscriptionId: "message:parent-relay",
      target: { kind: "session", id: parentId },
      eventId: envelope.id,
      type: `message.${input.payload.kind ?? "message"}`,
      subject: grant.boxSessionId,
      level: urgencyLevel(input.payload.urgency),
      cap: 3,
      rule: "sender-urgency",
      applied: false,
      grant: shadowDeliveryGrant({
        producer: {},
        subject: grant.boxSessionId,
        target: parentId,
      }),
      outcome,
      messageId: envelope.id,
    }
    appendLedgerLine(ledgerPath, line)
  }
  let result: Awaited<ReturnType<ParentRelayRegistry["sendMessage"]>>
  try {
    result = await input.registry.sendMessage(envelope, {
      source: provenance,
      origin: provenance,
      allowInterrupt: interruptDecision.allow,
      decision,
    })
  } catch (err) {
    writeLedger("dropped")
    return {
      ok: false,
      code: "relay_delivery_failed",
      message: err instanceof Error ? err.message : String(err),
    }
  }
  writeLedger(outcomeOf(result))
  // A REFUSED delivery (the parent's inbox is full) is not a success: the
  // ledger already records it as dropped, and the box must not be told its
  // report arrived. Do not slide the grant either - the relay did not work.
  if (result.refused !== undefined) {
    return {
      ok: false,
      code: "relay_inbox_full",
      message: `the parent session "${parentId}" could not take the report: its inbox is full`,
    }
  }
  const delivery: ParentRelayDelivery =
    result.delivered?.via === "wait"
      ? "waited"
      : result.delivered?.via === "steer"
        ? "steered"
        : result.delivered?.via === "interrupt"
          ? "interrupted"
          : !result.queued
            ? "enqueued"
            : "queued-next-turn"
  // SLIDING TTL: the relay just worked, so the grant's window slides one
  // more TTL forward (see `PARENT_RELAY_TTL_MS`).
  slideParentRelayGrant(grant, input.nowMs ?? Date.now())
  return {
    ok: true,
    messageId: result.messageId,
    delivery,
    urgencyApplied: result.urgencyApplied,
  }
}
