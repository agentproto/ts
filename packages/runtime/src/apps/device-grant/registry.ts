/**
 * Registry of device grants: which browser key may act for which app, and
 * until when.
 *
 * One file, `app-device-grants.json`, under the daemon's home, mode 0600,
 * written atomically (temp file in the same directory, then rename). It holds
 * fingerprints only: no code, no token, no private key, no public key (the
 * page sends its public key with each proof and the daemon checks
 * `sha256(spki) === deviceId`).
 *
 * Rules:
 *  - A grant lasts at most 12 hours from the moment it is written, with no
 *    extension. A row whose `expiresAt - grantedAt` is over 12 hours, is not
 *    positive, or whose `grantedAt` lies in the future is not trusted.
 *  - A file that cannot be read or parsed gives no right at all. A row that
 *    is malformed is not trusted either.
 *  - `check` re-reads the file and compares the expiry with the clock on every
 *    call; a short-lived token's own lifetime is not what decides.
 *  - At most 4 active grants per app. The fifth is refused; no older one is
 *    evicted.
 *  - A revocation is written before it is reported.
 *  - Rows finished (revoked or expired) for more than 24 hours are dropped at
 *    the next write.
 *
 * Limit, stated plainly: the daemon cannot stop a process that runs as the
 * same operating-system user and writes this file, its own grant included.
 * The 0600 mode and the checks above defend against the channels the daemon
 * serves and against a damaged file; they are not a defence against local
 * code with the operator's file rights (the same limit as the sealed copy of
 * the rules, `approvals/rules/seal.ts`). What protects the grant is the
 * device key and the human confirmation that creates it, not this file.
 */

import { randomBytes } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

import { agentprotoHome } from "../../agentproto-home.js"

export const DEVICE_GRANTS_FILE = "app-device-grants.json"
export const DEVICE_GRANT_MAX_MS = 12 * 60 * 60 * 1000
export const DEVICE_GRANT_MAX_ACTIVE_PER_APP = 4
export const DEVICE_GRANT_KEEP_FINISHED_MS = 24 * 60 * 60 * 1000
const LABEL_MAX = 64

export interface DeviceGrant {
  /** 16 random bytes, hex: the public name of the grant. */
  id: string
  appId: string
  /** Whole sha256 hex of the device key's SPKI. */
  deviceId: string
  /** Free text from the page: unverified, cleaned and bounded. */
  label: string
  /** Epoch ms. */
  grantedAt: number
  /** Epoch ms; `grantedAt` + 12 h at most. */
  expiresAt: number
  revokedAt?: number
}

export type GrantRefusal = "unknown" | "key_mismatch" | "app_mismatch" | "revoked" | "expired" | "unreadable"

export type CheckResult = { ok: true; grant: DeviceGrant } | { ok: false; reason: GrantRefusal }

export type CreateResult =
  | { ok: true; grant: DeviceGrant }
  | { ok: false; reason: "bad_input" | "too_many_grants" | "unreadable" | "unwritable" }

export type RevokeResult = { ok: true; grant: DeviceGrant } | { ok: false; reason: "unknown" | "app_mismatch" | "unreadable" | "unwritable" }

/** One line for the journal: public id and short fingerprint, never a token or a signature. */
export interface GrantEvent {
  type: "created" | "revoked" | "refused"
  grantId?: string
  appId: string
  deviceShort: string
  reason?: string
}

export interface DeviceGrantRegistryOptions {
  /** Defaults to `<agentproto home>/app-device-grants.json`. */
  file?: string
  now?: () => number
  onEvent?: (event: GrantEvent) => void
}

const HEX32 = /^[0-9a-f]{32}$/
const HEX64 = /^[0-9a-f]{64}$/

type Read = { ok: true; grants: DeviceGrant[] } | { ok: false }

function cleanLabel(label: unknown): string {
  if (typeof label !== "string") return ""
  // eslint-disable-next-line no-control-regex
  return label.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").trim().slice(0, LABEL_MAX)
}

function trusted(row: unknown, now: number): DeviceGrant | undefined {
  if (typeof row !== "object" || row === null) return undefined
  const r = row as Record<string, unknown>
  if (typeof r.id !== "string" || !HEX32.test(r.id)) return undefined
  if (typeof r.appId !== "string" || r.appId === "") return undefined
  if (typeof r.deviceId !== "string" || !HEX64.test(r.deviceId)) return undefined
  const { grantedAt, expiresAt, revokedAt } = r
  if (typeof grantedAt !== "number" || typeof expiresAt !== "number" || !Number.isFinite(grantedAt) || !Number.isFinite(expiresAt)) return undefined
  if (revokedAt !== undefined && (typeof revokedAt !== "number" || !Number.isFinite(revokedAt))) return undefined
  if (grantedAt > now) return undefined
  if (expiresAt <= grantedAt || expiresAt - grantedAt > DEVICE_GRANT_MAX_MS) return undefined
  return {
    id: r.id,
    appId: r.appId,
    deviceId: r.deviceId,
    label: cleanLabel(r.label),
    grantedAt,
    expiresAt,
    ...(revokedAt !== undefined ? { revokedAt } : {}),
  }
}

const finishedAt = (g: DeviceGrant): number => Math.min(g.expiresAt, g.revokedAt ?? Infinity)
const isActive = (g: DeviceGrant, now: number): boolean => g.revokedAt === undefined && now < g.expiresAt

export class DeviceGrantRegistry {
  private readonly file: string
  private readonly clock: () => number
  private readonly onEvent: (event: GrantEvent) => void

  constructor(opts: DeviceGrantRegistryOptions = {}) {
    this.file = opts.file ?? join(agentprotoHome(), DEVICE_GRANTS_FILE)
    this.clock = opts.now ?? Date.now
    this.onEvent = opts.onEvent ?? (() => undefined)
  }

  /** Every trusted row; an absent file is empty, an unreadable one gives no right. */
  private read(now: number): Read {
    let text: string
    try {
      text = readFileSync(this.file, "utf8")
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "ENOENT" ? { ok: true, grants: [] } : { ok: false }
    }
    try {
      const doc = JSON.parse(text) as { version?: unknown; grants?: unknown }
      if (doc === null || typeof doc !== "object" || doc.version !== 1 || !Array.isArray(doc.grants)) return { ok: false }
      const grants: DeviceGrant[] = []
      const ids = new Set<string>()
      for (const row of doc.grants) {
        const g = trusted(row, now)
        if (g !== undefined && !ids.has(g.id)) {
          ids.add(g.id)
          grants.push(g)
        }
      }
      return { ok: true, grants }
    } catch {
      return { ok: false }
    }
  }

  private write(grants: DeviceGrant[], now: number): boolean {
    const kept = grants.filter(g => now - finishedAt(g) <= DEVICE_GRANT_KEEP_FINISHED_MS)
    const tmp = `${this.file}.${randomBytes(6).toString("hex")}.tmp`
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      writeFileSync(tmp, `${JSON.stringify({ version: 1, grants: kept }, null, 2)}\n`, { mode: 0o600 })
      renameSync(tmp, this.file)
      return true
    } catch {
      try {
        unlinkSync(tmp)
      } catch {
        /* nothing to clean */
      }
      return false
    }
  }

  private emit(type: GrantEvent["type"], appId: string, deviceId: string, grantId?: string, reason?: string): void {
    try {
      this.onEvent({ type, appId, deviceShort: deviceId.slice(0, 12), ...(grantId !== undefined ? { grantId } : {}), ...(reason !== undefined ? { reason } : {}) })
    } catch {
      /* a journal failure never changes a decision */
    }
  }

  /** Write a new grant of 12 hours from now. Whether a human agreed is the caller's business. */
  create(input: { appId: string; deviceId: string; label?: string }): CreateResult {
    const now = this.clock()
    if (input.appId === "" || !HEX64.test(input.deviceId)) return { ok: false, reason: "bad_input" }
    const read = this.read(now)
    if (!read.ok) {
      this.emit("refused", input.appId, input.deviceId, undefined, "unreadable")
      return { ok: false, reason: "unreadable" }
    }
    if (read.grants.filter(g => g.appId === input.appId && isActive(g, now)).length >= DEVICE_GRANT_MAX_ACTIVE_PER_APP) {
      this.emit("refused", input.appId, input.deviceId, undefined, "too_many_grants")
      return { ok: false, reason: "too_many_grants" }
    }
    const grant: DeviceGrant = {
      id: randomBytes(16).toString("hex"),
      appId: input.appId,
      deviceId: input.deviceId,
      label: cleanLabel(input.label),
      grantedAt: now,
      expiresAt: now + DEVICE_GRANT_MAX_MS,
    }
    if (!this.write([...read.grants, grant], now)) return { ok: false, reason: "unwritable" }
    this.emit("created", grant.appId, grant.deviceId, grant.id)
    return { ok: true, grant }
  }

  /**
   * Is this grant valid for this key and this app right now? Re-reads the
   * file and the expiry on every call.
   */
  check(grantId: string, deviceId: string, appId: string, now: number = this.clock()): CheckResult {
    const read = this.read(now)
    if (!read.ok) return { ok: false, reason: "unreadable" }
    const grant = read.grants.find(g => g.id === grantId)
    if (grant === undefined) return this.refuse("unknown", appId, deviceId, grantId)
    if (grant.deviceId !== deviceId) return this.refuse("key_mismatch", appId, deviceId, grantId)
    if (grant.appId !== appId) return this.refuse("app_mismatch", appId, deviceId, grantId)
    // A revocation is final: a clock that moves back never brings a grant back.
    if (grant.revokedAt !== undefined) return this.refuse("revoked", appId, deviceId, grantId)
    if (now >= grant.expiresAt) return this.refuse("expired", appId, deviceId, grantId)
    return { ok: true, grant }
  }

  private refuse(reason: GrantRefusal, appId: string, deviceId: string, grantId: string): CheckResult {
    this.emit("refused", appId, deviceId, grantId, reason)
    return { ok: false, reason }
  }

  /** Revoke a grant. The row is on disk before this returns `ok`. Idempotent. */
  revoke(grantId: string, appId?: string): RevokeResult {
    const now = this.clock()
    const read = this.read(now)
    if (!read.ok) return { ok: false, reason: "unreadable" }
    const grant = read.grants.find(g => g.id === grantId)
    if (grant === undefined) return { ok: false, reason: "unknown" }
    if (appId !== undefined && grant.appId !== appId) return { ok: false, reason: "app_mismatch" }
    if (grant.revokedAt !== undefined) return { ok: true, grant }
    const revoked: DeviceGrant = { ...grant, revokedAt: now }
    if (!this.write(read.grants.map(g => (g.id === grantId ? revoked : g)), now)) return { ok: false, reason: "unwritable" }
    this.emit("revoked", revoked.appId, revoked.deviceId, revoked.id)
    return { ok: true, grant: revoked }
  }

  /** Active grants, for one app or all; empty when the file cannot be read. */
  list(appId?: string): DeviceGrant[] {
    const now = this.clock()
    const read = this.read(now)
    return read.ok ? read.grants.filter(g => isActive(g, now) && (appId === undefined || g.appId === appId)) : []
  }
}
