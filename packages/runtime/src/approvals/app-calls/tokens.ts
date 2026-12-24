/**
 * The call token: a short-lived secret the daemon hands to an app tool it
 * launched itself, bound to (app, tool, session, call). It proves to the daemon
 * that a request comes from that very call, not from anyone who merely names an
 * app or a session.
 *
 * Memory only, never a file: a daemon restart empties the table, so every token
 * of the previous run is unknown afterwards. Only a hash is kept as the key.
 * The token ends with the call (the caller drops it in a `finally`), when its
 * session retires, and at the latest after the tool's own timeout.
 */

import { createHash, randomBytes } from "node:crypto"

import type { AppManifestCategories } from "../classification.js"
import type { GateCall } from "../call-gate/types.js"
import type { RunLauncher } from "@agentproto/run"

/** The environment variable a driver lists in `sandbox.env.pass` to receive the token. */
export const APP_CALL_TOKEN_ENV = "AGENTPROTO_APP_CALL_TOKEN"

/** The header an app sends the token in. */
export const APP_CALL_TOKEN_HEADER = "x-agentproto-app-call"

/** The token header of a request as sent (several values read as one malformed value), or undefined when there is none. It gives no identity of its own: on `/mcp` `app_call` uses it, and the permissions tools to tell an app from the operator. */
export function appCallTokenOf(req: { headers: Record<string, string | string[] | undefined> }): string | undefined {
  const raw = req.headers[APP_CALL_TOKEN_HEADER]
  return Array.isArray(raw) ? raw.join(",") : raw
}

/** The most requests one call may open. Only requests really created count: a repeat that finds an open one is free. */
export const APP_CALL_MAX_REQUESTS = 5

/** The longest a token lives, whatever the tool's own timeout says. */
export const APP_CALL_TOKEN_MAX_MS = 30 * 60_000

const PREFIX = "apct_"
/** 32 random bytes, base64url, no padding. */
const TOKEN_BODY_LENGTH = 43
const TOKEN_RE = new RegExp(`^${PREFIX}[A-Za-z0-9_-]{${TOKEN_BODY_LENGTH}}$`)
/** The same shape inside any text, for the output scrubber. */
export const APP_CALL_TOKEN_IN_TEXT = new RegExp(`${PREFIX}[A-Za-z0-9_-]{${TOKEN_BODY_LENGTH}}`, "g")

/** What a live token stands for. Never holds the token itself. */
export interface AppCallGrant {
  appId: string
  toolId: string
  /** The session the call was made for, as the gate judged it. Absent: nobody the daemon can name. */
  sessionId?: string
  /** The daemon proved the session at launch (a session credential). A session that was only declared is `false`. */
  sessionProved: boolean
  /** The call exactly as the gate judged it at launch, so a later check judges the same call. */
  gateCall?: GateCall
  /** The approval the daemon consumed to let this call start (an exception, a yes). A `deny` that a person lifted for this call does not block its requests. */
  approvalId?: string
  /** `approvalId` is an exception that lifted a `deny`, not an ordinary yes: only then does a `deny` that appears during the call leave its requests open. */
  approvalException?: true
  /** The app's own approval this call was launched on (held for it, by name): the only one this token may consume besides unreserved ones. */
  reservedApprovalId?: string
  /** What the app's manifest declared about its approval requests when the call started. Absent: the manifest has no `approvals` block. */
  declared?: AppManifestCategories
  /** Every session behind the run this call is a step of, as the daemon knew them at launch (their refusals included). Internal: never in the token, never in an answer. */
  launchers?: readonly RunLauncher[]
  expiresAt: number
}

export type CallTokenCheck =
  | { ok: true; grant: AppCallGrant }
  | { ok: false; code: "app_call_malformed" | "app_call_unknown" | "app_call_expired"; message: string }

interface Entry extends AppCallGrant {
  /** Requests opened or being opened under this token. */
  opened: number
  /** The proof under a written `allow` rule is single use. */
  proof: "none" | "pending" | "served"
}

const live = new Map<string, Entry>()

function hashOf(raw: string): string {
  return createHash("sha256").update(raw).digest("hex")
}

function purgeExpired(now: number): void {
  for (const [h, e] of live) if (e.expiresAt <= now) live.delete(h)
}

/** Mints a token for one call. `end()` kills it (idempotent). */
export function mintCallToken(input: {
  appId: string
  toolId: string
  sessionId?: string
  sessionProved: boolean
  gateCall?: GateCall
  approvalId?: string
  approvalException?: true
  reservedApprovalId?: string
  declared?: AppManifestCategories
  launchers?: readonly RunLauncher[]
  /** The tool's own timeout; the token never outlives {@link APP_CALL_TOKEN_MAX_MS}. */
  timeoutMs?: number
  now?: number
}): { token: string; end: () => void } {
  const now = input.now ?? Date.now()
  purgeExpired(now)
  const token = `${PREFIX}${randomBytes(32).toString("base64url")}`
  const hash = hashOf(token)
  const ttl = Math.min(input.timeoutMs !== undefined && input.timeoutMs > 0 ? input.timeoutMs : APP_CALL_TOKEN_MAX_MS, APP_CALL_TOKEN_MAX_MS)
  live.set(hash, {
    appId: input.appId, toolId: input.toolId, sessionProved: input.sessionProved && input.sessionId !== undefined, expiresAt: now + ttl, proof: "none", opened: 0,
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    ...(input.gateCall !== undefined ? { gateCall: input.gateCall } : {}),
    ...(input.approvalId !== undefined ? { approvalId: input.approvalId } : {}),
    ...(input.approvalException ? { approvalException: true as const } : {}),
    ...(input.reservedApprovalId !== undefined ? { reservedApprovalId: input.reservedApprovalId } : {}),
    ...(input.declared !== undefined ? { declared: input.declared } : {}),
    ...(input.launchers !== undefined && input.launchers.length > 0 ? { launchers: input.launchers } : {}),
  })
  return { token, end: () => void live.delete(hash) }
}

/** Reads a token. A token that is unknown, ended or expired is refused, never read as "no token". Never throws. */
export function verifyCallToken(raw: string | undefined, now: number = Date.now()): CallTokenCheck {
  if (typeof raw !== "string" || !TOKEN_RE.test(raw)) {
    return { ok: false, code: "app_call_malformed", message: "the app call token is not well formed" }
  }
  const hash = hashOf(raw)
  const found = live.get(hash)
  if (found === undefined) {
    return { ok: false, code: "app_call_unknown", message: "the app call token is unknown or its call has ended" }
  }
  if (found.expiresAt <= now) {
    live.delete(hash)
    return { ok: false, code: "app_call_expired", message: "the app call token has expired" }
  }
  const { proof: _proof, opened: _opened, ...grant } = found
  return { ok: true, grant }
}

/** Reserves the single proof of a token. `false`: it is being served or was served already. */
export function reserveCallProof(raw: string): boolean {
  const found = live.get(hashOf(raw))
  if (found === undefined || found.proof !== "none") return false
  found.proof = "pending"
  return true
}

/** Settles the reservation: `served` burns the proof, otherwise the token may ask again. */
export function settleCallProof(raw: string, served: boolean): void {
  const found = live.get(hashOf(raw))
  if (found !== undefined) found.proof = served ? "served" : "none"
}

/** How many sessions' revocations are remembered; past it the oldest are forgotten and read as "revoked since". */
const REVOKED_MAX = 1024
let epoch = 0
let forgottenUpTo = 0
const revokedAt = new Map<string, number>()

/** A mark to compare against later: take it before waiting on anything (an approval), ask {@link revokedSince} after. */
export function revocationMark(): number {
  return epoch
}

/**
 * Was `sessionId` revoked after `mark`? Bounded: when the table forgot a revocation newer than the mark the
 * answer is yes, so a forgotten revocation can only withhold a token, never hand one to a retired session.
 */
export function revokedSince(sessionId: string, mark: number): boolean {
  return forgottenUpTo > mark || (revokedAt.get(sessionId) ?? 0) > mark
}

/** Takes one of the token's request places before a request is opened. `false`: all {@link APP_CALL_MAX_REQUESTS} are taken. */
export function reserveRequestSlot(raw: string): boolean {
  const found = live.get(hashOf(raw))
  if (found === undefined || found.opened >= APP_CALL_MAX_REQUESTS) return false
  found.opened++
  return true
}

/** Gives a place back: the request failed or turned out to be a repeat of an open one. */
export function releaseRequestSlot(raw: string): void {
  const found = live.get(hashOf(raw))
  if (found !== undefined && found.opened > 0) found.opened--
}

/** Kills every token of a session (it retired). Returns how many died. */
export function revokeCallTokensOf(sessionId: string): number {
  revokedAt.delete(sessionId)
  revokedAt.set(sessionId, ++epoch)
  while (revokedAt.size > REVOKED_MAX) {
    const [oldest, at] = revokedAt.entries().next().value as [string, number]
    revokedAt.delete(oldest)
    forgottenUpTo = Math.max(forgottenUpTo, at)
  }
  let n = 0
  for (const [h, e] of live) {
    if (e.sessionId === sessionId) { live.delete(h); n++ }
  }
  return n
}

/** Test seam: forget every token, as a daemon restart does. */
export function clearCallTokens(): void {
  live.clear()
  revokedAt.clear()
  epoch = 0
  forgottenUpTo = 0
}
