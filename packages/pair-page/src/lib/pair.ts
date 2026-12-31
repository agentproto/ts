/**
 * Shared by the pages and the pairing service worker (src/sw.ts): keep it
 * free of DOM-only imports.
 *
 * Layout (AIP-59 §5): one service worker registration per paired daemon,
 * scoped to `/d/<id>/` where `<id>` is the daemon fingerprint (32 hex).
 * Everything under that scope is proxied to the daemon through the E2E
 * rendezvous tunnel, so the Control Center loads from the daemon itself at
 * `/d/<id>/apps/@agentik/session-chat/ui/`. `/d/<id>` (no trailing slash) is
 * outside the scope: it is this bundle's own status page.
 */

/** The bundled worker (scripts/build.mjs → dist/pair-sw.js). Served from the
 *  root, so its default max scope `/` covers every `/d/<id>/`. */
export const PAIR_SW_URL = "/pair-sw.js"

/** Daemon path of the Control Center UI. */
export const CONTROL_CENTER_PATH = "/apps/@agentik/session-chat/ui/"

/** A daemon identity fingerprint (`identityFingerprint`): the first 32 hex
 *  chars (128 bits) of sha256 over the daemon's X25519 public key, lowercase. */
export const FINGERPRINT_RE = /^[0-9a-f]{32}$/

export function isPairingId(id: string | undefined | null): id is string {
  return typeof id === "string" && FINGERPRINT_RE.test(id)
}

/** `/d/<id>/`: the worker scope, and the prefix it strips before a request
 *  goes to the daemon. */
export function pairingScope(id: string): string {
  return `/d/${id}/`
}

/** `/d/<id>`: the status page (outside the worker scope). */
export function statusPath(id: string): string {
  return `/d/${id}`
}

export function controlCenterUrl(id: string): string {
  return `/d/${id}${CONTROL_CENTER_PATH}`
}

/** Tunnel state as the worker reports it: the pairing `ConnectionState`
 *  (`outdated` = the pairing predates the current pairing protocol), plus
 *  `not_paired` when no credential is stored for the scope. */
export type PairState = "connecting" | "open" | "offline" | "revoked" | "closed" | "not_paired" | "outdated"

/** Is a credential missing fatal? Not by itself: the browser may have lost its
 *  IndexedDB credential while still holding the recovery secret (a cookie, or
 *  the redundant IndexedDB copy), in which case the worker can reattach the
 *  device QR-lessly. Only "no credential AND no recovery record" means the
 *  phone really must pair again. */
export function shouldAttemptRecovery(hasCredential: boolean, hasRecovery: boolean): boolean {
  return hasCredential || hasRecovery
}

/** The offer or the stored credential predates the current pairing protocol
 *  (pairing's `protocol_outdated`, the daemon's `pairing_protocol_outdated`
 *  underneath): it can never work again, only a fresh pairing can. */
export function isOutdatedPairingError(err: unknown): boolean {
  for (let e = err, depth = 0; e && typeof e === "object" && depth < 4; depth++) {
    const { code, cause } = e as { code?: unknown; cause?: unknown }
    if (code === "protocol_outdated" || code === "pairing_protocol_outdated") return true
    e = cause
  }
  return false
}

/** After this many consecutive connection attempts that opened the socket but
 *  timed out in the handshake, the status page also suggests that the computer
 *  may be off or may no longer know this pairing. */
export const UNKNOWN_PAIRING_AFTER = 3

export interface AttemptOutcome {
  state: PairState
  error?: { code?: string }
}

/** Consecutive handshake-timeout attempts. Any success (`open`) resets it; a
 *  completed attempt that failed another way (e.g. a dial failure) breaks the
 *  streak. `connecting` is the next attempt starting, not an outcome. */
export function nextHandshakeTimeoutStreak(previous: number, outcome: AttemptOutcome): number {
  if (outcome.state === "open") return 0
  if (outcome.state === "connecting") return previous
  if (outcome.state === "offline") {
    return outcome.error?.code === "handshake_timeout" ? previous + 1 : 0
  }
  return 0
}

/** Whether the status page should show the "computer may be off, or may no
 *  longer know this pairing" hint for the current state. */
export function shouldSuggestUnknownPairing(streak: number, errorCode?: string): boolean {
  return streak >= UNKNOWN_PAIRING_AFTER && errorCode === "handshake_timeout"
}

/** Page → worker. */
export type PairWorkerRequest =
  | { type: "agentproto-pair:status" }
  | { type: "agentproto-pair:reconnect" }
  /** Drop the worker's client so the next request reconnects with the stored
   *  credential (sent after a re-pair replaced it). */
  | { type: "agentproto-pair:reset" }

/** Worker → page. */
export interface PairWorkerStatus {
  type: "agentproto-pair:state"
  id: string
  state: PairState
  daemonName?: string
  error?: { code: string; message: string }
  /** Consecutive connection attempts that opened the socket but timed out in
   *  the handshake (reset by any successful connection). */
  handshakeTimeouts?: number
}

export function isPairWorkerStatus(data: unknown): data is PairWorkerStatus {
  return (
    typeof data === "object" &&
    data !== null &&
    (data as { type?: unknown }).type === "agentproto-pair:state"
  )
}
