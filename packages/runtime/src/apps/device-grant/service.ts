/**
 * The three steps of a device grant, behind `POST /apps/<id>/device-grant/request|exchange|revoke` on the app's own origin.
 *
 *  1. request  `{ publicKey, label? }`: opens ONE approval of the reserved kind `app_device_grant` for the owner in person
 *     (`approvals/device-grant/engine-glue.ts`). The card names the app, the short fingerprint of the key and the duration;
 *     the label is the page's own words, cleaned, bounded and shown as not verified. Nothing is written yet. One request
 *     open per app, and at most one request per app per minute. The request lives 5 minutes and is never kept past a
 *     restart (an `apd_` id, `approvals/store.ts`): a restart closes it, and an older daemon never loads it.
 *  2. the owner's yes (on a surface outside the app's page) writes the grant, 12 hours from then, once. A no, an expiry, a
 *     cancellation or a restart writes nothing.
 *  3. exchange `{ grantId | requestId, publicKey, ts, nonce, signature }` (the signature binds the id sent, `proof.ts`'s
 *     message with that id as its one link): a valid grant AND a valid signature give a short
 *     token, kept in memory, that lives at most 15 minutes and never past the end of the grant. The grant is checked
 *     before the signature and its nonce, so a key that holds no grant never fills the nonce memory. Renewing is the same
 *     call; no human is asked again.
 *  revoke `{ grantId, publicKey, ts, nonce, signature }`: the page ends its own grant; the row is on disk before the
 *  answer and the grant's tokens are dropped.
 *
 * A token stands for `{ appId, deviceId, grantId }` (`CallerProof` kind `app-device`). Every use re-reads the grant
 * (`registry.check`): a revoked or finished grant stops its tokens at once.
 *
 * Journal: every request, creation, exchange, refusal and revocation is written with the public ids (request, grant) and
 * the short fingerprint only; never a token, a signature or a key.
 *
 * Limits, stated plainly: a local program can forge `Origin` and loopback; what protects a grant is the device key and the
 * owner's confirmation, not a header. A token is a bearer token for at most 15 minutes. A grant proves a browser the
 * owner authorised for one app, not that the owner is present, and never stands for the operator.
 */

import { createPublicKey, randomBytes } from "node:crypto"

import { APP_DEVICE_GRANT_KIND, type DeviceGrantOutcome } from "../../approvals/device-grant/kind.js"
import { mintDeviceGrantMark } from "../../approvals/device-grant/mark.js"
import type { ApprovalsEngine } from "../../approvals/engine.js"
import { newOperationId } from "../../approvals/request-intake/operation-id.js"
import { ApprovalError, type ApprovalRecord } from "../../approvals/types.js"
import { DEVICE_PROOF_PREFIX, createNonceStore, deviceIdOf, verifyDeviceSignature, type DeviceProofUsage } from "./proof.js"
import type { DeviceTokenVerifier } from "./shared.js"
import { DEVICE_GRANT_MAX_ACTIVE_PER_APP, DEVICE_GRANT_MAX_MS, DeviceGrantRegistry, type GrantEvent } from "./registry.js"
import { installDeviceGrants } from "./shared.js"

export { APP_DEVICE_HEADER } from "./shared.js"
/** A token lives at most this long, and never past the end of its grant. */
export const DEVICE_TOKEN_MAX_MS = 15 * 60_000
/** At most one request per app in this time. */
export const DEVICE_REQUEST_MIN_INTERVAL_MS = 60_000
/** A request the owner has not answered in this time ends with nothing written. */
export const DEVICE_REQUEST_TTL_MS = 5 * 60_000
export const DEVICE_LABEL_MAX = 64
/** How often the daemon's service drops what ended from its memory (`DeviceGrantService#sweep`). */
export const DEVICE_SWEEP_INTERVAL_MS = 60_000
/** After a no or an expiry, the app waits this long before asking again (whatever key it shows: a new key does not start afresh), doubled at each new one, up to `DEVICE_REQUEST_BACKOFF_MAX_MS`; a yes starts it afresh. */
export const DEVICE_REQUEST_BACKOFF_MS = 15 * 60_000
export const DEVICE_REQUEST_BACKOFF_MAX_MS = 12 * 3_600_000
const TOKENS_PER_GRANT = 4
const MAX_TOKENS = 512
const HEX32 = /^[0-9a-f]{32}$/
const TOKEN = /^[A-Za-z0-9_-]{43}$/
const KEY = /^[A-Za-z0-9_-]{1,512}$/

export interface DeviceGrantJournalEvent {
  type: "requested" | "created" | "exchanged" | "refused" | "revoked"
  appId: string
  /** The first 12 hex of the key fingerprint: for display only. */
  deviceShort?: string
  grantId?: string
  requestId?: string
  reason?: string
}

export type DeviceGrantRefusal = { ok: false; status: number; error: string; message: string }

export interface DeviceGrantServiceOptions {
  registry: DeviceGrantRegistry
  /** The approvals engine the request opens in; undefined while it is not there. */
  engine: () => Pick<ApprovalsEngine, "openRequest" | "get"> | undefined
  now?: () => number
  journal?: (event: DeviceGrantJournalEvent) => void
  /** Nonce memory of the signatures (`proof.ts#createNonceStore`). */
  seenNonce?: (nonce: string, expiresAt: number) => boolean
}

interface OpenRequest { appId: string; deviceId: string; label: string; at: number }
interface Backoff { count: number; until: number }
interface Token { appId: string; deviceId: string; grantId: string; expiresAt: number; issuedAt: number }

const refusal = (status: number, error: string, message: string): DeviceGrantRefusal => ({ ok: false, status, error, message })

/** The page's own words: no control, format or direction character, one line, bounded. Shown as not verified. */
export function cleanDeviceLabel(label: unknown): string {
  if (typeof label !== "string") return ""
  return label
    .normalize("NFC")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u115f\u1160\u180e\u200b-\u200f\u2028-\u202f\u205f-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb]/g, " ")
    .replace(/[\ud800-\udfff]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, DEVICE_LABEL_MAX)
}

/** The title of the section that carries the page's own label: the words are the page's, and nothing in them is checked. */
export const DEVICE_LABEL_SECTION_TITLE = "Name given by the page (not verified)"

/**
 * The card of a request, in the preview convention every approval surface reads (`summary`, `sections`): the app, the
 * short fingerprint, the duration and, when the page gave one, its label under a title that says it is not verified.
 * No other key: a surface shows everything here, and leaves nothing out.
 */
export function deviceGrantPreview(input: { appId: string; deviceShort: string; hours: number; label: string }): { summary: string; sections: Array<{ title: string; text: string }> } {
  const { appId, deviceShort, hours, label } = input
  return {
    summary:
      `A page of the app ${appId} asks that one browser may act for this app for ${hours} hours. ` +
      `Key fingerprint: ${deviceShort}. The page shows the same fingerprint: refuse if it differs, or if you did not ask for this.`,
    sections: [
      { title: "App", text: appId },
      { title: "Key fingerprint", text: deviceShort },
      { title: "Duration", text: `${hours} hours` },
      ...(label !== "" ? [{ title: DEVICE_LABEL_SECTION_TITLE, text: label }] : []),
    ],
  }
}

/** A P-256 public key, DER SPKI in base64url; undefined for anything else. */
function readKey(publicKey: unknown): Uint8Array | undefined {
  if (typeof publicKey !== "string" || !KEY.test(publicKey)) return undefined
  const spki = Buffer.from(publicKey, "base64url")
  try {
    const key = createPublicKey({ key: spki, format: "der", type: "spki" })
    return key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "prime256v1" ? new Uint8Array(spki) : undefined
  } catch {
    return undefined
  }
}

/**
 * The message a page signs, built by the daemon from what it knows (origin, app) and the page's `ts`, `nonce` and the id
 * it sent (`grantId`, or `requestId` for the first exchange after the owner's yes), on the last line.
 */
export function deviceProofMessage(usage: DeviceProofUsage, origin: string, appId: string, ts: number, nonce: string, boundId: string): string {
  return [DEVICE_PROOF_PREFIX, usage, origin, appId, String(ts), nonce, boundId].join("\n")
}

const GRANT_REFUSALS: Record<string, [number, string, string]> = {
  unknown: [403, "device_grant_unknown", "no device grant of this app has this id"],
  app_mismatch: [403, "device_grant_unknown", "no device grant of this app has this id"],
  key_mismatch: [403, "device_key_mismatch", "this key is not the key of the grant"],
  revoked: [403, "device_grant_revoked", "this device grant was revoked"],
  expired: [403, "device_grant_expired", "this device grant is over; ask for a new one"],
  unreadable: [503, "device_grants_unreadable", "the device grants cannot be read, so none is valid"],
}

export class DeviceGrantService implements DeviceTokenVerifier {
  private readonly registry: DeviceGrantRegistry
  private readonly engine: DeviceGrantServiceOptions["engine"]
  private readonly clock: () => number
  private readonly journal: (event: DeviceGrantJournalEvent) => void
  private readonly seenNonce: (nonce: string, expiresAt: number) => boolean
  /** Requests this process opened, by approval id: what a yes writes comes from here, never from the stored payload. */
  private readonly requests = new Map<string, OpenRequest>()
  /** App -> the one request it may have open. */
  private readonly openByApp = new Map<string, string>()
  private readonly lastRequestAt = new Map<string, number>()
  /** App -> how many of its requests in a row ended with a no or unanswered, and until when it may not ask again. Per app, not per key. */
  private readonly backoff = new Map<string, Backoff>()
  /** Approval id -> the grant its yes wrote, until that grant is revoked or over (`sweep`, `dropTokens`). */
  private readonly grantOfRequest = new Map<string, { grantId: string; expiresAt: number }>()
  private readonly tokens = new Map<string, Token>()

  constructor(opts: DeviceGrantServiceOptions) {
    this.registry = opts.registry
    this.engine = opts.engine
    this.clock = opts.now ?? Date.now
    this.journal = opts.journal ?? (() => undefined)
    this.seenNonce = opts.seenNonce ?? createNonceStore(this.clock)
  }

  private note(event: DeviceGrantJournalEvent): void {
    try {
      this.journal(event)
    } catch {
      /* a journal failure never changes a decision */
    }
  }

  private refuse(appId: string, r: DeviceGrantRefusal, extra: Omit<DeviceGrantJournalEvent, "type" | "appId" | "reason"> = {}): DeviceGrantRefusal {
    this.note({ type: "refused", appId, reason: r.error, ...extra })
    return r
  }

  /** Step 1: open the owner's request. `appId` and `origin` come from the edge, never from the body. */
  request(input: { appId: string; origin: string; publicKey: unknown; label: unknown }): { ok: true; requestId: string; deviceShort: string; durationMs: number; expiresAt: string } | DeviceGrantRefusal {
    const { appId } = input
    const spki = readKey(input.publicKey)
    if (spki === undefined) return this.refuse(appId, refusal(400, "device_key_invalid", "publicKey must be a P-256 public key, DER SPKI in base64url"))
    const deviceId = deviceIdOf(spki)
    const deviceShort = deviceId.slice(0, 12)
    const engine = this.engine()
    if (engine === undefined) return this.refuse(appId, refusal(503, "approvals_unavailable", "the approvals engine is not running"), { deviceShort })
    const now = this.clock()
    this.sweep(now)
    const waits = this.backoff.get(appId)
    if (waits !== undefined && now < waits.until) {
      return this.refuse(appId, refusal(429, "device_grant_backoff", `the last request of this app was refused or not answered; it may ask again in ${Math.ceil((waits.until - now) / 60_000)} minutes`), { deviceShort })
    }
    const open = this.openByApp.get(appId)
    if (open !== undefined && engine.get(open)?.status === "pending") {
      return this.refuse(appId, refusal(409, "device_grant_busy", "this app already has a device-grant request waiting for the owner"), { deviceShort })
    }
    const last = this.lastRequestAt.get(appId)
    if (last !== undefined && now - last < DEVICE_REQUEST_MIN_INTERVAL_MS && now >= last) {
      return this.refuse(appId, refusal(429, "device_grant_busy", "this app asked for a device grant a moment ago; try again in a minute"), { deviceShort })
    }
    if (this.registry.list(appId).length >= DEVICE_GRANT_MAX_ACTIVE_PER_APP) {
      return this.refuse(appId, refusal(409, "device_grant_limit", `this app already has ${DEVICE_GRANT_MAX_ACTIVE_PER_APP} active device grants; revoke one first`), { deviceShort })
    }
    const label = cleanDeviceLabel(input.label)
    const hours = DEVICE_GRANT_MAX_MS / 3_600_000
    this.lastRequestAt.set(appId, now)
    let record: ApprovalRecord
    try {
      record = engine.openRequest(
        {
          kind: APP_DEVICE_GRANT_KIND,
          appId,
          title: `Let one browser act for the app ${appId} for ${hours} hours (key ${deviceShort}): refuse if you did not ask for it`,
          preview: deviceGrantPreview({ appId, deviceShort, hours, label }),
          payload: { appId, deviceId, label, origin: input.origin },
          expiresAt: new Date(now + DEVICE_REQUEST_TTL_MS).toISOString(),
          wake: false,
          facts: { source: { type: "host", id: "app_device_grant", verified: true }, category: "authority", control: "host" },
          intake: { operationId: newOperationId(), personal: true },
          // The mark carries the one function that writes the grant, after the owner's yes only (`approvals/device-grant/engine-glue.ts`).
          deviceGrantMark: mintDeviceGrantMark(approved => this.applyApproved(approved)),
        },
        // The requester is the page that asked: its app and its whole key fingerprint. Never the operator or a session.
        { appDevice: { appId, deviceId } },
      ).record
    } catch (err) {
      if (err instanceof ApprovalError && err.code === "owner_unknown") {
        return this.refuse(appId, refusal(503, "device_grant_no_owner", "no approval channel can recognise the owner, so a device grant cannot be confirmed"), { deviceShort })
      }
      return this.refuse(appId, refusal(503, "device_grant_request_failed", "the request could not be opened"), { deviceShort })
    }
    this.requests.set(record.id, { appId, deviceId, label, at: now })
    this.openByApp.set(appId, record.id)
    this.note({ type: "requested", appId, deviceShort, requestId: record.id })
    return { ok: true, requestId: record.id, deviceShort, durationMs: DEVICE_GRANT_MAX_MS, expiresAt: record.expiresAt ?? new Date(now + DEVICE_REQUEST_TTL_MS).toISOString() }
  }

  /**
   * What this service keeps in memory, brought back to what is still live, whatever the pages do next: requests that
   * ended are settled (`settleEnded`), the request -> grant links of a grant that is over are dropped, and so are the
   * tokens past their end. Run before every request, exchange and revoke, and on a timer (`startDeviceGrants`).
   */
  sweep(now: number = this.clock()): void {
    const engine = this.engine()
    if (engine !== undefined) this.settleEnded(engine, now)
    for (const [id, g] of this.grantOfRequest) if (now >= g.expiresAt) this.grantOfRequest.delete(id)
    for (const [t, v] of this.tokens) if (now >= v.expiresAt) this.tokens.delete(t)
  }

  /** Requests that ended without a yes start or lengthen their key's wait; then they are forgotten. */
  private settleEnded(engine: Pick<ApprovalsEngine, "get">, now: number): void {
    for (const [key, b] of this.backoff) if (now > b.until + DEVICE_REQUEST_BACKOFF_MAX_MS) this.backoff.delete(key)
    for (const [id, r] of this.requests) {
      const record = engine.get(id)
      if (record?.status === "pending") continue
      // A yes is the glue's to apply (it may still be on its way): kept as before, then forgotten.
      if (record?.status === "approved" || record?.status === "consumed") {
        if (now - r.at > 2 * DEVICE_REQUEST_TTL_MS) this.requests.delete(id)
        continue
      }
      // A no, an expiry, a withdrawal, or a request this engine no longer knows: the app waits longer each time.
      const endedAt = Date.parse(record?.decision?.decidedAt ?? record?.expiresAt ?? "") || now
      const key = r.appId
      const count = (this.backoff.get(key)?.count ?? 0) + 1
      this.backoff.set(key, { count, until: endedAt + Math.min(DEVICE_REQUEST_BACKOFF_MS * 2 ** (count - 1), DEVICE_REQUEST_BACKOFF_MAX_MS) })
      this.requests.delete(id)
    }
  }

  /** Step 2, called by the engine after the owner's yes on a request this process opened, through the request's mark. */
  applyApproved(record: ApprovalRecord): DeviceGrantOutcome {
    const req = this.requests.get(record.id)
    this.requests.delete(record.id)
    if (req !== undefined && this.openByApp.get(req.appId) === record.id) this.openByApp.delete(req.appId)
    if (req === undefined || record.appId !== req.appId) return { granted: false, reason: "not_opened_by_daemon" }
    const created = this.registry.create({ appId: req.appId, deviceId: req.deviceId, label: req.label })
    if (!created.ok) return { granted: false, reason: created.reason }
    this.grantOfRequest.set(record.id, { grantId: created.grant.id, expiresAt: created.grant.expiresAt })
    // The owner said yes: the app's wait starts afresh.
    this.backoff.delete(req.appId)
    return { granted: true, grantId: created.grant.id }
  }

  /** The grant a request led to, or why there is none (still waiting, refused). Only for the key and app that asked. */
  private grantOf(requestId: unknown, appId: string, deviceId: string): string | DeviceGrantRefusal {
    if (typeof requestId !== "string") return refusal(400, "bad_request", "grantId or requestId is required")
    const granted = this.grantOfRequest.get(requestId)
    if (granted !== undefined) return granted.grantId
    const req = this.requests.get(requestId)
    if (req !== undefined && req.appId === appId && req.deviceId === deviceId && this.engine()?.get(requestId)?.status === "pending") {
      return refusal(409, "device_grant_pending", "the owner has not answered yet")
    }
    return refusal(403, "device_grant_refused", "no device grant came of this request")
  }

  /** Steps 3 and revoke share this: the grant first, then the signature and its nonce. */
  private proven(usage: DeviceProofUsage, input: { appId: string; origin: string; body: Record<string, unknown> }, accept: ReadonlySet<string>):
    { ok: true; grantId: string; deviceId: string; grantExpiresAt?: number; finished?: true } | DeviceGrantRefusal {
    const { appId, origin, body } = input
    this.sweep()
    const spki = readKey(body.publicKey)
    if (spki === undefined) return this.refuse(appId, refusal(400, "device_key_invalid", "publicKey must be a P-256 public key, DER SPKI in base64url"))
    const deviceId = deviceIdOf(spki)
    const deviceShort = deviceId.slice(0, 12)
    let grantId: string
    // The signature binds the id the page sent: the grant's, or (a first exchange) the request's.
    const bound = typeof body.grantId === "string" ? body.grantId : typeof body.requestId === "string" ? body.requestId : ""
    if (typeof body.grantId === "string") {
      if (!HEX32.test(body.grantId)) return this.refuse(appId, refusal(400, "bad_request", "grantId is 32 hex characters"), { deviceShort })
      grantId = body.grantId
    } else if (usage === "exchange") {
      const found = this.grantOf(body.requestId, appId, deviceId)
      if (typeof found !== "string") return this.refuse(appId, found, { deviceShort })
      grantId = found
    } else {
      return this.refuse(appId, refusal(400, "bad_request", "grantId is required"), { deviceShort })
    }
    if (typeof body.ts !== "number" || !Number.isSafeInteger(body.ts) || body.ts < 0 || typeof body.nonce !== "string" || typeof body.signature !== "string") {
      return this.refuse(appId, refusal(400, "bad_request", "ts (integer ms), nonce and signature are required"), { deviceShort, grantId })
    }
    const now = this.clock()
    // The grant before the signature: a key that holds no grant never reaches the nonce memory.
    const check = this.registry.check(grantId, deviceId, appId, now)
    let grantExpiresAt: number | undefined
    let finished: true | undefined
    if (check.ok) grantExpiresAt = check.grant.expiresAt
    else if (accept.has(check.reason)) finished = true
    else {
      const [status, error, message] = GRANT_REFUSALS[check.reason] ?? [403, "device_grant_unknown", "no such device grant"]
      return refusal(status, error, message) // the registry already wrote the refusal in the journal
    }
    const verdict = verifyDeviceSignature({
      spki, deviceId, signature: body.signature, now, seenNonce: this.seenNonce,
      message: deviceProofMessage(usage, origin, appId, body.ts, body.nonce, bound),
      expect: { usage, origin, appId },
    })
    if (!verdict.ok) {
      const stale = verdict.reason === "stale" || verdict.reason === "replayed"
      return this.refuse(appId, stale
        ? refusal(403, "device_proof_stale", "this proof is too old, too far ahead, or already used: sign a new one")
        : verdict.reason === "bad_message"
          ? refusal(400, "bad_request", "ts or nonce is not valid")
          : refusal(403, "device_key_mismatch", "the signature does not match this key"), { deviceShort, grantId })
    }
    return { ok: true, grantId, deviceId, ...(grantExpiresAt !== undefined ? { grantExpiresAt } : {}), ...(finished ? { finished } : {}) }
  }

  /** Step 3: a short token for a valid grant and signature. */
  exchange(input: { appId: string; origin: string; body: Record<string, unknown> }): { ok: true; token: string; expiresAt: number; grantId: string; grantExpiresAt: number } | DeviceGrantRefusal {
    const proven = this.proven("exchange", input, new Set())
    if (!proven.ok) return proven
    const { grantId, deviceId } = proven
    const grantExpiresAt = proven.grantExpiresAt!
    const now = this.clock()
    const mine = [...this.tokens].filter(([, v]) => v.grantId === grantId).sort((a, b) => a[1].issuedAt - b[1].issuedAt)
    // A few tabs of one browser may each hold one; the oldest goes first.
    for (const [t] of mine.slice(0, Math.max(0, mine.length - (TOKENS_PER_GRANT - 1)))) this.tokens.delete(t)
    if (this.tokens.size >= MAX_TOKENS) return this.refuse(input.appId, refusal(503, "device_grant_busy", "too many device tokens are live; try again later"), { deviceShort: deviceId.slice(0, 12), grantId })
    const token = randomBytes(32).toString("base64url")
    const expiresAt = Math.min(now + DEVICE_TOKEN_MAX_MS, grantExpiresAt)
    this.tokens.set(token, { appId: input.appId, deviceId, grantId, expiresAt, issuedAt: now })
    this.note({ type: "exchanged", appId: input.appId, deviceShort: deviceId.slice(0, 12), grantId })
    return { ok: true, token, expiresAt, grantId, grantExpiresAt }
  }

  /** The page ends its own grant. Idempotent for a grant already finished. */
  revoke(input: { appId: string; origin: string; body: Record<string, unknown> }): { ok: true; grantId: string } | DeviceGrantRefusal {
    const proven = this.proven("revoke", input, new Set(["revoked", "expired"]))
    if (!proven.ok) return proven
    const done = this.registry.revoke(proven.grantId, input.appId)
    if (!done.ok) {
      const r = done.reason === "unwritable" || done.reason === "unreadable"
        ? refusal(503, "device_grants_unwritable", "the revocation could not be written")
        : refusal(403, "device_grant_unknown", "no device grant of this app has this id")
      return this.refuse(input.appId, r, { deviceShort: proven.deviceId.slice(0, 12), grantId: proven.grantId })
    }
    this.dropTokens(proven.grantId)
    return { ok: true, grantId: proven.grantId }
  }

  /** Forget every token of a grant (revoked here or elsewhere), and the request that led to it. */
  dropTokens(grantId: string): void {
    for (const [t, v] of this.tokens) if (v.grantId === grantId) this.tokens.delete(t)
    for (const [id, g] of this.grantOfRequest) if (g.grantId === grantId) this.grantOfRequest.delete(id)
  }

  /** What a token stands for right now, or undefined. Re-reads the grant on every call. */
  verifyToken(token: string): { appId: string; deviceId: string; grantId: string } | undefined {
    if (!TOKEN.test(token)) return undefined
    const entry = this.tokens.get(token)
    if (entry === undefined) return undefined
    const now = this.clock()
    if (now >= entry.expiresAt) {
      this.tokens.delete(token)
      return undefined
    }
    if (!this.registry.check(entry.grantId, entry.deviceId, entry.appId, now).ok) {
      this.dropTokens(entry.grantId)
      return undefined
    }
    return { appId: entry.appId, deviceId: entry.deviceId, grantId: entry.grantId }
  }

  /** A request carried a device token that is not usable here: written in the journal, with the app it was sent to. */
  noteTokenRefused(appId: string | undefined, reason = "device_token_refused"): void {
    this.note({ type: "refused", appId: appId ?? "-", reason })
  }
}

/** The registry's own events (created, revoked, refused), in the same journal. */
export const registryJournal = (journal: (event: DeviceGrantJournalEvent) => void) => (e: GrantEvent): void =>
  journal({ type: e.type, appId: e.appId, deviceShort: e.deviceShort, ...(e.grantId !== undefined ? { grantId: e.grantId } : {}), ...(e.reason !== undefined ? { reason: e.reason } : {}) })

/** The default journal: one line on the daemon's log. Public ids and the short fingerprint only. */
export function logDeviceGrantEvent(event: DeviceGrantJournalEvent): void {
  console.info(`[app-device-grant] ${JSON.stringify(event)}`)
}

/**
 * The daemon's wiring: a registry under the daemon's home, requests in `engine`, the journal on the daemon's log; the
 * service is installed for the request layer. `enabled` false (a daemon that persists nothing): no service, every
 * device token is refused and the routes answer 503. The service sweeps its memory once a minute (`sweep`), so what a
 * page left behind does not wait for its next call. `stop` removes it and ends the timer.
 */
export function startDeviceGrants(engine: () => Pick<ApprovalsEngine, "openRequest" | "get"> | undefined, enabled: boolean): { service?: DeviceGrantService; stop: () => void } {
  const service = enabled ? new DeviceGrantService({ registry: new DeviceGrantRegistry({ onEvent: registryJournal(logDeviceGrantEvent) }), engine, journal: logDeviceGrantEvent }) : undefined
  const uninstall = installDeviceGrants(service)
  const timer = service === undefined ? undefined : setInterval(() => {
    try {
      service.sweep()
    } catch {
      /* a failed sweep is tried again at the next tick */
    }
  }, DEVICE_SWEEP_INTERVAL_MS)
  timer?.unref?.()
  return { ...(service ? { service } : {}), stop: () => { if (timer !== undefined) clearInterval(timer); uninstall() } }
}
