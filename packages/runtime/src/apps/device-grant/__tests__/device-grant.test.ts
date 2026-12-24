import { generateKeyPairSync, randomBytes, sign } from "node:crypto"
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { DEVICE_GRANT_MAX_MS, DeviceGrantRegistry, type GrantEvent } from "../registry.js"
import { createNonceStore, deviceIdOf, verifyDeviceSignature } from "../proof.js"

let dir: string
let file: string
let t: number
const HOUR = 3_600_000

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "device-grants-"))
  file = join(dir, "app-device-grants.json")
  t = 1_800_000_000_000
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const registry = (events?: GrantEvent[]) => new DeviceGrantRegistry({ file, now: () => t, onEvent: e => events?.push(e) })
const dev = (c: string) => c.repeat(64)

function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" })
  const spki = new Uint8Array(publicKey.export({ format: "der", type: "spki" }))
  return { spki, deviceId: deviceIdOf(spki), privateKey }
}

function message(over: { usage?: string; ts?: number; nonce?: string; appId?: string } = {}) {
  const nonce = over.nonce ?? randomBytes(16).toString("base64url")
  return ["agentproto-app-device/v1", over.usage ?? "exchange", "http://app.localhost:1", over.appId ?? "app-a", String(over.ts ?? t), nonce, "grant-x"].join("\n")
}
const signed = (k: ReturnType<typeof keyPair>, m: string) => sign("sha256", Buffer.from(m), { key: k.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")

describe("verifyDeviceSignature", () => {
  const run = (k: ReturnType<typeof keyPair>, m: string, sig: string, seen = createNonceStore(() => t), deviceId = k.deviceId) =>
    verifyDeviceSignature({ spki: k.spki, deviceId, message: m, signature: sig, now: t, seenNonce: seen })

  it("accepts a genuine exchange and revoke message", () => {
    const k = keyPair()
    for (const usage of ["exchange", "revoke"]) {
      const m = message({ usage })
      expect(run(k, m, signed(k, m))).toMatchObject({ ok: true, message: { usage, appId: "app-a" } })
    }
  })

  it("another key is refused, and a short or altered fingerprint too", () => {
    const k = keyPair()
    const other = keyPair()
    const m = message()
    expect(run(k, m, signed(k, m), undefined, other.deviceId)).toEqual({ ok: false, reason: "key_mismatch" })
    expect(run(k, m, signed(k, m), undefined, k.deviceId.slice(0, 12))).toEqual({ ok: false, reason: "key_mismatch" })
    // the right fingerprint with a signature from another key
    expect(run(k, m, signed(other, m))).toEqual({ ok: false, reason: "bad_signature" })
  })

  it("refuses a usage that is not exchange or revoke, such as approval", () => {
    const k = keyPair()
    for (const usage of ["approval", "confirm", ""]) {
      const m = message({ usage })
      expect(run(k, m, signed(k, m))).toEqual({ ok: false, reason: "bad_message" })
    }
  })

  it("a message altered after signing is refused", () => {
    const k = keyPair()
    const m = message()
    expect(run(k, m.replace("app-a", "app-b"), signed(k, m))).toEqual({ ok: false, reason: "bad_signature" })
  })

  it("keeps a window of 60 s either way", () => {
    const k = keyPair()
    for (const [skew, ok] of [[60_000, true], [-60_000, true], [60_001, false], [-60_001, false]] as const) {
      const m = message({ ts: t - skew })
      expect(run(k, m, signed(k, m)).ok).toBe(ok)
    }
  })

  it("a replayed nonce is refused, and a forged message does not burn the nonce", () => {
    const k = keyPair()
    const other = keyPair()
    const seen = createNonceStore(() => t)
    const m = message({ nonce: "A".repeat(22) })
    expect(run(k, m, signed(other, m), seen).ok).toBe(false)
    expect(run(k, m, signed(k, m), seen).ok).toBe(true)
    expect(run(k, m, signed(k, m), seen)).toEqual({ ok: false, reason: "replayed" })
  })

  it("a nonce store at capacity fails closed", () => {
    const seen = createNonceStore(() => t, 1)
    expect(seen("a", t + 1000)).toBe(false)
    expect(seen("b", t + 1000)).toBe(true)
  })

  it("a key that is not P-256 is refused", () => {
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "secp256k1" })
    const spki = new Uint8Array(publicKey.export({ format: "der", type: "spki" }))
    const m = message()
    const sig = sign("sha256", Buffer.from(m), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")
    expect(verifyDeviceSignature({ spki, deviceId: deviceIdOf(spki), message: m, signature: sig, now: t, seenNonce: () => false }).ok).toBe(false)
  })
})

describe("DeviceGrantRegistry", () => {
  it("creates a 12 h grant in a 0600 file with fingerprints only", () => {
    const r = registry()
    const c = r.create({ appId: "app-a", deviceId: dev("a"), label: "Laptop\nbrowser" })
    expect(c.ok).toBe(true)
    if (!c.ok) return
    expect(c.grant.expiresAt - c.grant.grantedAt).toBe(DEVICE_GRANT_MAX_MS)
    expect(c.grant.label).toBe("Laptop browser")
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(readFileSync(file, "utf8")).not.toMatch(/token|signature|private/i)
    expect(r.check(c.grant.id, dev("a"), "app-a").ok).toBe(true)
  })

  it("another key or another app is refused", () => {
    const r = registry()
    const c = r.create({ appId: "app-a", deviceId: dev("a") })
    if (!c.ok) throw new Error("create")
    expect(r.check(c.grant.id, dev("b"), "app-a")).toEqual({ ok: false, reason: "key_mismatch" })
    expect(r.check(c.grant.id, dev("a"), "app-b")).toEqual({ ok: false, reason: "app_mismatch" })
    expect(r.check("0".repeat(32), dev("a"), "app-a")).toEqual({ ok: false, reason: "unknown" })
  })

  it("a revoked grant is refused at once and the revocation is on disk", () => {
    const r = registry()
    const c = r.create({ appId: "app-a", deviceId: dev("a") })
    if (!c.ok) throw new Error("create")
    t += 1000
    expect(r.revoke(c.grant.id, "app-a").ok).toBe(true)
    expect(JSON.parse(readFileSync(file, "utf8")).grants[0].revokedAt).toBe(t)
    expect(r.check(c.grant.id, dev("a"), "app-a")).toEqual({ ok: false, reason: "revoked" })
    expect(r.revoke(c.grant.id).ok).toBe(true)
    expect(r.revoke(c.grant.id, "app-b")).toEqual({ ok: false, reason: "app_mismatch" })
  })

  it("expires at 12 h, and 12 h + 1 s is refused", () => {
    const r = registry()
    const c = r.create({ appId: "app-a", deviceId: dev("a") })
    if (!c.ok) throw new Error("create")
    expect(r.check(c.grant.id, dev("a"), "app-a", t + DEVICE_GRANT_MAX_MS - 1).ok).toBe(true)
    expect(r.check(c.grant.id, dev("a"), "app-a", t + DEVICE_GRANT_MAX_MS + 1000)).toEqual({ ok: false, reason: "expired" })
  })

  it("re-reads the expiry on each call, even with an old short token in hand", () => {
    const r = registry()
    const c = r.create({ appId: "app-a", deviceId: dev("a") })
    if (!c.ok) throw new Error("create")
    t += DEVICE_GRANT_MAX_MS - 1000
    expect(r.check(c.grant.id, dev("a"), "app-a").ok).toBe(true)
    t += 2000
    expect(r.check(c.grant.id, dev("a"), "app-a")).toEqual({ ok: false, reason: "expired" })
  })

  it("survives a restart: a new instance reads the file", () => {
    const c = registry().create({ appId: "app-a", deviceId: dev("a") })
    if (!c.ok) throw new Error("create")
    t += HOUR
    const again = registry()
    expect(again.check(c.grant.id, dev("a"), "app-a").ok).toBe(true)
    again.revoke(c.grant.id)
    expect(registry().check(c.grant.id, dev("a"), "app-a")).toEqual({ ok: false, reason: "revoked" })
  })

  it("a corrupt or unreadable file gives no right and is not overwritten", () => {
    const c = registry().create({ appId: "app-a", deviceId: dev("a") })
    if (!c.ok) throw new Error("create")
    for (const bad of ["{not json", JSON.stringify({ version: 2, grants: [] }), JSON.stringify({ version: 1 }), "[]"]) {
      writeFileSync(file, bad)
      const r = registry()
      expect(r.check(c.grant.id, dev("a"), "app-a")).toEqual({ ok: false, reason: "unreadable" })
      expect(r.create({ appId: "app-a", deviceId: dev("b") })).toEqual({ ok: false, reason: "unreadable" })
      expect(r.revoke(c.grant.id)).toEqual({ ok: false, reason: "unreadable" })
      expect(r.list()).toEqual([])
      expect(readFileSync(file, "utf8")).toBe(bad)
    }
    rmSync(file)
    writeFileSync(file, "{}")
    chmodSync(file, 0o000)
    if (process.getuid?.() !== 0) expect(registry().check(c.grant.id, dev("a"), "app-a")).toEqual({ ok: false, reason: "unreadable" })
    chmodSync(file, 0o600)
  })

  it("does not trust a row longer than 12 h, a row dated in the future, or a malformed row", () => {
    const row = (id: string, grantedAt: number, expiresAt: number, extra: object = {}) => ({ id, appId: "app-a", deviceId: dev("a"), label: "", grantedAt, expiresAt, ...extra })
    const long = "1".repeat(32), future = "2".repeat(32), good = "3".repeat(32), shortId = "4".repeat(8), backwards = "5".repeat(32)
    writeFileSync(file, JSON.stringify({
      version: 1,
      grants: [
        row(long, t - HOUR, t - HOUR + DEVICE_GRANT_MAX_MS + 1000),
        row(future, t + HOUR, t + 2 * HOUR),
        row(good, t - HOUR, t + HOUR),
        row(shortId, t - HOUR, t + HOUR),
        row(backwards, t, t - 1),
      ],
    }))
    const r = registry()
    expect(r.check(long, dev("a"), "app-a")).toEqual({ ok: false, reason: "unknown" })
    expect(r.check(future, dev("a"), "app-a")).toEqual({ ok: false, reason: "unknown" })
    expect(r.check(backwards, dev("a"), "app-a")).toEqual({ ok: false, reason: "unknown" })
    expect(r.check(shortId, dev("a"), "app-a")).toEqual({ ok: false, reason: "unknown" })
    expect(r.check(good, dev("a"), "app-a").ok).toBe(true)
  })

  it("refuses a fifth active grant for an app, evicts none, and counts per app", () => {
    const r = registry()
    const ids: string[] = []
    for (const c of "abcd") {
      const g = r.create({ appId: "app-a", deviceId: dev(c) })
      if (!g.ok) throw new Error("create")
      ids.push(g.grant.id)
    }
    expect(r.create({ appId: "app-a", deviceId: dev("e") })).toEqual({ ok: false, reason: "too_many_grants" })
    for (const [i, c] of [..."abcd"].entries()) expect(r.check(ids[i]!, dev(c), "app-a").ok).toBe(true)
    expect(r.create({ appId: "app-b", deviceId: dev("e") }).ok).toBe(true)
    r.revoke(ids[0]!)
    expect(r.create({ appId: "app-a", deviceId: dev("e") }).ok).toBe(true)
  })

  it("drops rows finished for more than 24 h at the next write", () => {
    const t0 = t
    const ids = () => JSON.parse(readFileSync(file, "utf8")).grants.map((g: { id: string }) => g.id) as string[]
    const expired = registry().create({ appId: "app-a", deviceId: dev("a") })
    const revoked = registry().create({ appId: "app-a", deviceId: dev("b") })
    if (!expired.ok || !revoked.ok) throw new Error("create")
    // Revoked at t0: it finishes at t0. The other one finishes when it expires, at t0 + 12 h.
    registry().revoke(revoked.grant.id)
    t = t0 + 24 * HOUR - 1000
    registry().create({ appId: "app-a", deviceId: dev("c") })
    expect(ids()).toEqual(expect.arrayContaining([expired.grant.id, revoked.grant.id]))
    expect(ids()).toHaveLength(3)
    t = t0 + 24 * HOUR + 1000
    registry().create({ appId: "app-a", deviceId: dev("d") })
    expect(ids()).not.toContain(revoked.grant.id)
    expect(ids()).toContain(expired.grant.id)
    t = t0 + DEVICE_GRANT_MAX_MS + 24 * HOUR + 1000
    registry().create({ appId: "app-a", deviceId: dev("e") })
    expect(ids()).not.toContain(expired.grant.id)
    expect(ids()).toHaveLength(3)
  })

  it("a revoked grant stays refused when the clock moves back", () => {
    const t0 = t
    const r = registry()
    const c = r.create({ appId: "app-a", deviceId: dev("a") })
    if (!c.ok) throw new Error("create")
    t = t0 + 2000
    expect(r.revoke(c.grant.id).ok).toBe(true)
    t = t0 + 1000
    expect(r.check(c.grant.id, dev("a"), "app-a")).toEqual({ ok: false, reason: "revoked" })
    expect(r.list("app-a")).toEqual([])
  })

  it("journals created, refused and revoked with a short fingerprint and no secret", () => {
    const events: GrantEvent[] = []
    const r = registry(events)
    const c = r.create({ appId: "app-a", deviceId: dev("a") })
    if (!c.ok) throw new Error("create")
    r.check(c.grant.id, dev("b"), "app-a")
    r.revoke(c.grant.id)
    expect(events.map(e => e.type)).toEqual(["created", "refused", "revoked"])
    expect(events.every(e => e.deviceShort.length === 12)).toBe(true)
    // No temporary file is left behind next to the registry.
    expect(readdirSync(dir)).toEqual(["app-device-grants.json"])
  })
})
