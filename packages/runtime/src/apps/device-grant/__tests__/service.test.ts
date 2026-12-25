/**
 * The device-grant service over a real approvals engine and a real registry in a temporary folder, with an injected clock.
 * Every value is invented.
 */
import { generateKeyPairSync, randomBytes, sign } from "node:crypto"
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { APP_DEVICE_GRANT_KIND } from "../../../approvals/device-grant/kind.js"
import { createDeviceGrantGlue } from "../../../approvals/device-grant/engine-glue.js"
import { mintDeviceGrantMark } from "../../../approvals/device-grant/mark.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../../../approvals/engine.js"
import { WEB_CLICK_CHANNEL } from "../../../approvals/registry.js"
import { newOperationId } from "../../../approvals/request-intake/operation-id.js"
import type { ApprovalRecord, ApprovalRequester } from "../../../approvals/types.js"
import { demandeurOfRequester } from "../../../approvals/request-intake/demandeur.js"
import { targetOfRecord } from "../../../approvals/classification.js"
import { createSessionEventBus } from "../../../sessions/event-bus.js"
import { deviceIdOf } from "../proof.js"
import { DEVICE_GRANT_MAX_MS, DeviceGrantRegistry } from "../registry.js"
import { DEVICE_REQUEST_BACKOFF_MAX_MS, DEVICE_REQUEST_BACKOFF_MS, DEVICE_REQUEST_TTL_MS, DEVICE_TOKEN_MAX_MS, DEVICE_REQUEST_MIN_INTERVAL_MS, DEVICE_LABEL_SECTION_TITLE, DeviceGrantService, cleanDeviceLabel, deviceGrantPreview, deviceProofMessage, type DeviceGrantJournalEvent } from "../service.js"

const APP = "@acme/notes"
const OTHER = "@acme/other"
const ORIGIN = "http://acme-notes.localhost:4711"

let dir: string
let t: number
let engine: ApprovalsEngine
let journal: DeviceGrantJournalEvent[]
let nonces: string[]
let registry: DeviceGrantRegistry
let service: DeviceGrantService

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "device-grant-service-"))
  t = Date.now()
  engine = createApprovalsEngine({
    homeDir: join(dir, "approvals"), sessionEvents: createSessionEventBus(), channels: [WEB_CLICK_CHANNEL],
    owner: { channels: [WEB_CLICK_CHANNEL], isOwner: (_c, actor) => actor === "owner" },
  })
  journal = []
  nonces = []
  registry = new DeviceGrantRegistry({ file: join(dir, "app-device-grants.json"), now: () => t })
  const seen = new Set<string>()
  service = new DeviceGrantService({
    registry, engine: () => engine, now: () => t, journal: e => void journal.push(e),
    seenNonce: n => { nonces.push(n); if (seen.has(n)) return true; seen.add(n); return false },
  })
})
afterEach(() => {
  engine.dispose()
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" })
  const spki = publicKey.export({ format: "der", type: "spki" })
  return { publicKey: Buffer.from(spki).toString("base64url"), deviceId: deviceIdOf(new Uint8Array(spki)), privateKey }
}
type Key = ReturnType<typeof keyPair>
function proof(k: Key, usage: "exchange" | "revoke", grantId: string, over: { ts?: number; nonce?: string; appId?: string; origin?: string } = {}) {
  const ts = over.ts ?? t
  const nonce = over.nonce ?? randomBytes(16).toString("base64url")
  const message = deviceProofMessage(usage, over.origin ?? ORIGIN, over.appId ?? APP, ts, nonce, grantId)
  return { publicKey: k.publicKey, grantId, ts, nonce, signature: sign("sha256", Buffer.from(message), { key: k.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url") }
}
const ask = (k: Key, appId = APP, label: unknown = "My laptop") => service.request({ appId, origin: ORIGIN, publicKey: k.publicKey, label })
const answer = (id: string, decision: "approve" | "deny", actorId = "owner") => engine.decideByChannel(id, decision, WEB_CLICK_CHANNEL, { ipAddress: "127.0.0.1", userAgent: "test", actorId })

/** A grant the owner approved: its id. */
async function granted(k: Key, appId = APP): Promise<string> {
  const r = ask(k, appId)
  if (!r.ok) throw new Error(r.error)
  const record = await answer(r.requestId, "approve")
  expect(record.deviceGrantOutcome).toMatchObject({ granted: true })
  return record.deviceGrantOutcome!.grantId!
}

describe("a device grant exists only after the owner's yes", () => {
  it("opens one personal request of the reserved kind with the app, the short fingerprint and the duration; nothing is written yet", () => {
    const k = keyPair()
    const r = ask(k)
    expect(r).toMatchObject({ ok: true, deviceShort: k.deviceId.slice(0, 12), durationMs: DEVICE_GRANT_MAX_MS })
    if (!r.ok) return
    const record = engine.get(r.requestId)!
    expect(record).toMatchObject({ kind: APP_DEVICE_GRANT_KIND, personal: true, status: "pending", appId: APP })
    // The page that asked is the requester, with its whole key: never the operator, never a session.
    expect(record.requestedBy).toEqual({ appDevice: { appId: APP, deviceId: k.deviceId } })
    expect(record.responders ?? [{ who: "owner" }]).toEqual([{ who: "owner" }])
    expect(record.title).toContain(APP)
    expect(record.title).toContain(k.deviceId.slice(0, 12))
    expect(JSON.stringify(record.preview)).toContain("12 hours")
    expect(registry.list(APP)).toEqual([])
    // The page can only wait.
    expect(service.exchange({ appId: APP, origin: ORIGIN, body: { ...proof(k, "exchange", "0".repeat(32)), grantId: undefined, requestId: r.requestId } })).toMatchObject({ ok: false, status: 409, error: "device_grant_pending" })
  })

  it("a no writes nothing, and the page is told so", async () => {
    const k = keyPair()
    const r = ask(k)
    if (!r.ok) throw new Error(r.error)
    const record = await answer(r.requestId, "deny")
    expect(record.deviceGrantOutcome).toBeUndefined()
    expect(registry.list(APP)).toEqual([])
    expect(service.exchange({ appId: APP, origin: ORIGIN, body: { ...proof(k, "exchange", "0".repeat(32)), grantId: undefined, requestId: r.requestId } })).toMatchObject({ ok: false, error: "device_grant_refused" })
  })

  it("a yes writes one grant of 12 hours, which the page exchanges with the request id", async () => {
    const k = keyPair()
    const grantId = await granted(k)
    expect(registry.list(APP)).toEqual([expect.objectContaining({ id: grantId, deviceId: k.deviceId, label: "My laptop", grantedAt: t, expiresAt: t + DEVICE_GRANT_MAX_MS })])
    // The service writes the request; the creation is the registry's own event (`registryJournal`), not wired in this rig.
    expect(journal.map(e => e.type)).toEqual(["requested"])
  })

  it("one approval serves once: the glue writes on the first yes only, and not for a request it did not open", () => {
    const glue = createDeviceGrantGlue()
    const writes: string[] = []
    const mark = mintDeviceGrantMark(r => { writes.push(r.id); return { granted: true, grantId: "g" } })
    const record = { id: "apr_x", kind: APP_DEVICE_GRANT_KIND, personal: true, status: "approved", decision: { decision: "approved", channel: WEB_CLICK_CHANNEL, decidedAt: "now" } } as unknown as ApprovalRecord
    glue.noteOpened({ kind: APP_DEVICE_GRANT_KIND, deviceGrantMark: mark }, record)
    expect(glue.afterDecision(record, true).deviceGrantOutcome).toEqual({ granted: true, grantId: "g" })
    expect(glue.afterDecision(record, true).deviceGrantOutcome).toEqual({ granted: false, reason: "not_opened_by_daemon" })
    expect(glue.afterDecision({ ...record, id: "apr_never" }, true).deviceGrantOutcome).toEqual({ granted: false, reason: "not_opened_by_daemon" })
    expect(writes).toEqual(["apr_x"])
  })

  it("a yes that is not the owner's writes nothing", () => {
    const glue = createDeviceGrantGlue()
    let writes = 0
    const record = { id: "apr_y", kind: APP_DEVICE_GRANT_KIND, personal: true, status: "approved", decision: { decision: "approved", channel: WEB_CLICK_CHANNEL, decidedAt: "now" } } as unknown as ApprovalRecord
    glue.noteOpened({ kind: APP_DEVICE_GRANT_KIND, deviceGrantMark: mintDeviceGrantMark(() => { writes++; return { granted: true } }) }, record)
    expect(glue.afterDecision(record, false).deviceGrantOutcome).toEqual({ granted: false, reason: "not_owner" })
    expect(writes).toBe(0)
  })
})

describe("the reserved kind is never answered by a rule, a delegate or anyone but the owner", () => {
  const base = { kind: APP_DEVICE_GRANT_KIND, title: "t", preview: {}, payload: {} }

  it("cannot be opened without the daemon's mark, nor with responders, another approver or a reopening", () => {
    const mark = () => mintDeviceGrantMark(() => ({ granted: true }))
    const intake = () => ({ operationId: newOperationId(), personal: true as const })
    expect(() => engine.openRequest({ ...base, intake: intake() }, { operator: true })).toThrow(/reserved/)
    expect(() => engine.openRequest({ ...base, intake: intake(), deviceGrantMark: {} as never }, { operator: true })).toThrow(/reserved/)
    expect(() => engine.request({ ...base, intake: intake() }, { sessionId: "sess_a" })).toThrow(/reserved/)
    // A rule's responders, an agent approver, a designated operator, no `personal`: refused.
    expect(() => engine.openRequest({ ...base, intake: intake(), deviceGrantMark: mark(), facts: { responders: [{ who: "delegate" }] } as never }, { operator: true })).toThrow(/owner in person/)
    expect(() => engine.openRequest({ ...base, intake: intake(), deviceGrantMark: mark(), approver: "agent" }, { operator: true })).toThrow(/owner in person/)
    expect(() => engine.openRequest({ ...base, intake: intake(), deviceGrantMark: mark(), approver: "any" }, { operator: true })).toThrow(/owner in person/)
    expect(() => engine.openRequest({ ...base, intake: { operationId: newOperationId() }, deviceGrantMark: mark() }, { operator: true })).toThrow(/owner in person/)
    expect(() => engine.openRequest({ ...base, deviceGrantMark: mark() }, { operator: true })).toThrow(/owner in person/)
    expect(engine.list()).toEqual([])
  })

  it("a delegate and a channel answer that is not the owner's are refused; nothing is written", async () => {
    const k = keyPair()
    const r = ask(k)
    if (!r.ok) throw new Error(r.error)
    await expect(engine.decideByDelegate(r.requestId, { operator: "operator://someone", sessionId: "sess_d" }, "approve")).rejects.toThrow()
    await expect(answer(r.requestId, "approve", "not-the-owner")).rejects.toThrow(/owner in person/)
    expect(engine.get(r.requestId)?.status).toBe("pending")
    expect(registry.list(APP)).toEqual([])
  })
})

describe("one request at a time, and not too often", () => {
  it("a second request while one waits is busy; after a yes, the next one waits a minute", async () => {
    const r1 = ask(keyPair())
    if (!r1.ok) throw new Error(r1.error)
    expect(ask(keyPair())).toMatchObject({ ok: false, status: 409, error: "device_grant_busy" })
    // Another app is not held back by this one.
    expect(ask(keyPair(), OTHER)).toMatchObject({ ok: true })
    await answer(r1.requestId, "approve")
    expect(ask(keyPair())).toMatchObject({ ok: false, status: 429, error: "device_grant_busy" })
    t += DEVICE_REQUEST_MIN_INTERVAL_MS
    expect(ask(keyPair())).toMatchObject({ ok: true })
  })

  it("after a no, the app waits 15 minutes, doubled each time, at most 12 hours, whatever key it shows next", async () => {
    const MIN = 60_000
    const refusedAgain = async (wait: number) => {
      const r = ask(keyPair())
      if (!r.ok) throw new Error(`${r.error}: ${r.message}`)
      await answer(r.requestId, "deny")
      // Just before the end of the wait: a new key of the same app is refused, and nothing is opened.
      t = Date.parse(engine.get(r.requestId)!.decision!.decidedAt) + wait - 1000
      const before = engine.list().length
      expect(ask(keyPair())).toMatchObject({ ok: false, status: 429, error: "device_grant_backoff" })
      expect(engine.list()).toHaveLength(before)
      t += 1000
    }
    await refusedAgain(DEVICE_REQUEST_BACKOFF_MS)
    await refusedAgain(2 * DEVICE_REQUEST_BACKOFF_MS)
    await refusedAgain(4 * DEVICE_REQUEST_BACKOFF_MS)
    for (const wait of [8, 16, 32]) await refusedAgain(Math.min(wait * DEVICE_REQUEST_BACKOFF_MS, DEVICE_REQUEST_BACKOFF_MAX_MS))
    await refusedAgain(DEVICE_REQUEST_BACKOFF_MAX_MS)
    // Another app is not held back.
    expect(ask(keyPair(), OTHER)).toMatchObject({ ok: true })
    expect(15 * MIN).toBe(DEVICE_REQUEST_BACKOFF_MS)
  })

  it("a no, then a new key: refused; a yes starts the wait afresh", async () => {
    const first = ask(keyPair())
    if (!first.ok) throw new Error(first.error)
    await answer(first.requestId, "deny")
    t = Date.parse(engine.get(first.requestId)!.decision!.decidedAt) + DEVICE_REQUEST_MIN_INTERVAL_MS
    expect(ask(keyPair())).toMatchObject({ ok: false, status: 429, error: "device_grant_backoff" })
    // A second no doubles the wait.
    t = Date.parse(engine.get(first.requestId)!.decision!.decidedAt) + DEVICE_REQUEST_BACKOFF_MS
    const second = ask(keyPair())
    if (!second.ok) throw new Error(second.error)
    await answer(second.requestId, "deny")
    t = Date.parse(engine.get(second.requestId)!.decision!.decidedAt) + DEVICE_REQUEST_BACKOFF_MS
    expect(ask(keyPair())).toMatchObject({ ok: false, status: 429, error: "device_grant_backoff" })
    t = Date.parse(engine.get(second.requestId)!.decision!.decidedAt) + 2 * DEVICE_REQUEST_BACKOFF_MS
    // A yes: the count goes back to zero, so the next no waits 15 minutes again, not 60.
    const yes = ask(keyPair())
    if (!yes.ok) throw new Error(yes.error)
    await answer(yes.requestId, "approve")
    t += DEVICE_REQUEST_MIN_INTERVAL_MS
    const third = ask(keyPair())
    if (!third.ok) throw new Error(third.error)
    await answer(third.requestId, "deny")
    t = Date.parse(engine.get(third.requestId)!.decision!.decidedAt) + DEVICE_REQUEST_BACKOFF_MS - 1000
    expect(ask(keyPair())).toMatchObject({ ok: false, status: 429, error: "device_grant_backoff" })
    t += 1000
    expect(ask(keyPair())).toMatchObject({ ok: true })
  })

  it("an unanswered request counts as a no: the app's next request, with any key, waits 15 minutes from its end", () => {
    // A clock set in the past, so that the engine sees the request's end now.
    let tl = Date.now() - DEVICE_REQUEST_TTL_MS - 1000
    const late = new DeviceGrantService({ registry, engine: () => engine, now: () => tl })
    const k = keyPair()
    const r = late.request({ appId: APP, origin: ORIGIN, publicKey: k.publicKey, label: "x" })
    if (!r.ok) throw new Error(r.error)
    expect(engine.get(r.requestId)?.status).toBe("expired")
    const ended = Date.parse(engine.get(r.requestId)!.expiresAt!)
    tl = ended + DEVICE_REQUEST_BACKOFF_MS - 1000
    expect(late.request({ appId: APP, origin: ORIGIN, publicKey: keyPair().publicKey, label: "x" })).toMatchObject({ ok: false, status: 429, error: "device_grant_backoff" })
    tl += 1000
    expect(late.request({ appId: APP, origin: ORIGIN, publicKey: k.publicKey, label: "x" })).toMatchObject({ ok: true })
  })

  it("the fifth active grant is refused at the request", async () => {
    for (let i = 0; i < 4; i++) {
      await granted(keyPair())
      t += DEVICE_REQUEST_MIN_INTERVAL_MS
    }
    expect(ask(keyPair())).toMatchObject({ ok: false, error: "device_grant_limit" })
    expect(registry.list(APP)).toHaveLength(4)
  })

  it("a key that is not P-256 SPKI is refused before anything is opened", () => {
    const { publicKey } = generateKeyPairSync("ed25519")
    for (const bad of [Buffer.from(publicKey.export({ format: "der", type: "spki" })).toString("base64url"), "not a key", "", 42, undefined]) {
      expect(service.request({ appId: APP, origin: ORIGIN, publicKey: bad, label: "x" })).toMatchObject({ ok: false, error: "device_key_invalid" })
    }
    expect(engine.list()).toEqual([])
  })
})

describe("the label is the page's own words", () => {
  it("is cleaned, bounded, and shown as not verified", () => {
    const hostile = `Owner's phone\u202e\u200b\n\u0007${"x".repeat(200)}`
    const clean = cleanDeviceLabel(hostile)
    expect(clean.length).toBeLessThanOrEqual(64)
    // eslint-disable-next-line no-control-regex
    expect(clean).not.toMatch(/[\u0000-\u001f\u200b\u202e]/)
    const r = ask(keyPair(), APP, hostile)
    if (!r.ok) throw new Error(r.error)
    // In the preview convention every surface reads, and nothing else: the label is a section that says it is not verified.
    const preview = engine.get(r.requestId)!.preview as Record<string, unknown>
    expect(Object.keys(preview).sort()).toEqual(["sections", "summary"])
    expect(preview.sections).toContainEqual({ title: DEVICE_LABEL_SECTION_TITLE, text: clean })
    expect(DEVICE_LABEL_SECTION_TITLE).toContain("not verified")
    expect(cleanDeviceLabel(42)).toBe("")
  })

  it("the card names the app, the short fingerprint and the duration in sections; no label, no label section", () => {
    const k = keyPair()
    const r = ask(k, APP, "")
    if (!r.ok) throw new Error(r.error)
    expect(engine.get(r.requestId)!.preview).toEqual({
      summary: expect.stringContaining(k.deviceId.slice(0, 12)),
      sections: [
        { title: "App", text: APP },
        { title: "Key fingerprint", text: k.deviceId.slice(0, 12) },
        { title: "Duration", text: "12 hours" },
      ],
    })
    expect(deviceGrantPreview({ appId: APP, deviceShort: "abc", hours: 12, label: "Laptop" }).sections.at(-1)).toEqual({ title: DEVICE_LABEL_SECTION_TITLE, text: "Laptop" })
  })
})

describe("nothing is kept in memory for what is over", () => {
  type Memory = { requests: Map<string, unknown>; grantOfRequest: Map<string, unknown>; tokens: Map<string, unknown> }
  const memory = () => service as unknown as Memory

  it("the glue forgets a request at its expiry, its cancellation, and any decision, the owner's or not", () => {
    const glue = createDeviceGrantGlue()
    const mark = () => mintDeviceGrantMark(() => ({ granted: true, grantId: "g" }))
    const rec = (id: string, decision: "approved" | "denied" = "approved") =>
      ({ id, kind: APP_DEVICE_GRANT_KIND, personal: true, status: decision, decision: { decision, channel: WEB_CLICK_CHANNEL, decidedAt: "now" } }) as unknown as ApprovalRecord
    for (const id of ["apd_expired", "apd_cancelled", "apd_not_owner", "apd_denied", "apd_yes"]) glue.noteOpened({ kind: APP_DEVICE_GRANT_KIND, deviceGrantMark: mark() }, rec(id))
    expect(glue.openedCount()).toBe(5)
    glue.forget("apd_expired")
    glue.forget("apd_cancelled")
    expect(glue.openedCount()).toBe(3)
    // A yes that is not the owner's writes nothing, and the request is forgotten all the same.
    expect(glue.afterDecision(rec("apd_not_owner"), false).deviceGrantOutcome).toEqual({ granted: false, reason: "not_owner" })
    expect(glue.afterDecision(rec("apd_not_owner"), true).deviceGrantOutcome).toEqual({ granted: false, reason: "not_opened_by_daemon" })
    glue.afterDecision(rec("apd_denied", "denied"), true)
    glue.afterDecision(rec("apd_yes"), true)
    expect(glue.openedCount()).toBe(0)
  })

  it("a withdrawn request takes no yes after, and writes nothing", async () => {
    const k = keyPair()
    const r = ask(k)
    if (!r.ok) throw new Error(r.error)
    await engine.cancel(r.requestId, { appDevice: { appId: APP, deviceId: k.deviceId } })
    expect(engine.get(r.requestId)?.status).toBe("cancelled")
    await expect(answer(r.requestId, "approve")).rejects.toThrow()
    expect(registry.list(APP)).toEqual([])
  })

  it("a request that ended is settled by the sweep, without waiting for the app's next request", async () => {
    const r = ask(keyPair())
    if (!r.ok) throw new Error(r.error)
    await answer(r.requestId, "deny")
    expect(memory().requests.size).toBe(1)
    service.sweep()
    expect(memory().requests.size).toBe(0)
    // The no still counts: the app's next request waits.
    t = Date.parse(engine.get(r.requestId)!.decision!.decidedAt) + DEVICE_REQUEST_MIN_INTERVAL_MS
    expect(ask(keyPair())).toMatchObject({ ok: false, status: 429, error: "device_grant_backoff" })
  })

  it("the link from a request to its grant goes when the grant is revoked, or when it is over", async () => {
    const k = keyPair()
    const r = ask(k)
    if (!r.ok) throw new Error(r.error)
    const grantId = (await answer(r.requestId, "approve")).deviceGrantOutcome!.grantId!
    expect(memory().grantOfRequest.size).toBe(1)
    expect(service.revoke({ appId: APP, origin: ORIGIN, body: proof(k, "revoke", grantId) })).toEqual({ ok: true, grantId })
    expect(memory().grantOfRequest.size).toBe(0)
    expect(service.exchange({ appId: APP, origin: ORIGIN, body: { ...proof(k, "exchange", r.requestId), grantId: undefined, requestId: r.requestId } })).toMatchObject({ ok: false, error: "device_grant_refused" })

    t += DEVICE_REQUEST_MIN_INTERVAL_MS
    const k2 = keyPair()
    const r2 = ask(k2)
    if (!r2.ok) throw new Error(r2.error)
    await answer(r2.requestId, "approve")
    const token = service.exchange({ appId: APP, origin: ORIGIN, body: { ...proof(k2, "exchange", r2.requestId), grantId: undefined, requestId: r2.requestId } })
    expect(token).toMatchObject({ ok: true })
    expect(memory().grantOfRequest.size).toBe(1)
    expect(memory().tokens.size).toBe(1)
    t += DEVICE_GRANT_MAX_MS
    service.sweep()
    expect(memory().grantOfRequest.size).toBe(0)
    expect(memory().tokens.size).toBe(0)
  })
})

describe("exchange", () => {
  it("gives a short token, at most 15 minutes and never past the grant", async () => {
    const k = keyPair()
    const grantId = await granted(k)
    const a = service.exchange({ appId: APP, origin: ORIGIN, body: proof(k, "exchange", grantId) })
    expect(a).toMatchObject({ ok: true, expiresAt: t + DEVICE_TOKEN_MAX_MS, grantId })
    if (!a.ok) return
    expect(service.verifyToken(a.token)).toEqual({ appId: APP, deviceId: k.deviceId, grantId })
    t += DEVICE_GRANT_MAX_MS - 5 * 60_000
    const b = service.exchange({ appId: APP, origin: ORIGIN, body: proof(k, "exchange", grantId) })
    expect(b).toMatchObject({ ok: true, expiresAt: t + 5 * 60_000 })
    expect(journal.filter(e => e.type === "exchanged")).toHaveLength(2)
    // Never a token or a signature in the journal.
    const text = JSON.stringify(journal)
    if (b.ok) expect(text).not.toContain(b.token)
    expect(text).not.toContain(k.publicKey)
  })

  it("a revoked grant, or one at 12 h + 1 s, gives no token and stops the ones it gave", async () => {
    const k = keyPair()
    const grantId = await granted(k)
    const a = service.exchange({ appId: APP, origin: ORIGIN, body: proof(k, "exchange", grantId) })
    if (!a.ok) throw new Error(a.error)
    expect(service.revoke({ appId: APP, origin: ORIGIN, body: proof(k, "revoke", grantId) })).toEqual({ ok: true, grantId })
    expect(service.verifyToken(a.token)).toBeUndefined()
    expect(service.exchange({ appId: APP, origin: ORIGIN, body: proof(k, "exchange", grantId) })).toMatchObject({ ok: false, error: "device_grant_revoked" })
    // Revoking again is not an error.
    expect(service.revoke({ appId: APP, origin: ORIGIN, body: proof(k, "revoke", grantId) })).toEqual({ ok: true, grantId })

    t += DEVICE_REQUEST_MIN_INTERVAL_MS
    const k2 = keyPair()
    const g2 = await granted(k2)
    const b = service.exchange({ appId: APP, origin: ORIGIN, body: proof(k2, "exchange", g2) })
    if (!b.ok) throw new Error(b.error)
    t += DEVICE_GRANT_MAX_MS + 1000
    expect(service.verifyToken(b.token)).toBeUndefined()
    expect(service.exchange({ appId: APP, origin: ORIGIN, body: proof(k2, "exchange", g2) })).toMatchObject({ ok: false, error: "device_grant_expired" })
  })

  it("checks the grant before the signature: a key with no grant, or an unknown grant, never reaches the nonce memory", async () => {
    const k = keyPair()
    const grantId = await granted(k)
    const stranger = keyPair()
    expect(service.exchange({ appId: APP, origin: ORIGIN, body: proof(stranger, "exchange", grantId) })).toMatchObject({ ok: false, error: "device_key_mismatch" })
    expect(service.exchange({ appId: APP, origin: ORIGIN, body: proof(k, "exchange", "f".repeat(32)) })).toMatchObject({ ok: false, error: "device_grant_unknown" })
    expect(service.exchange({ appId: OTHER, origin: ORIGIN, body: proof(k, "exchange", grantId, { appId: OTHER }) })).toMatchObject({ ok: false, error: "device_grant_unknown" })
    expect(nonces).toEqual([])
    // A genuine one spends its nonce; the same proof again is refused.
    const p = proof(k, "exchange", grantId)
    expect(service.exchange({ appId: APP, origin: ORIGIN, body: p })).toMatchObject({ ok: true })
    expect(nonces).toEqual([p.nonce])
    expect(service.exchange({ appId: APP, origin: ORIGIN, body: p })).toMatchObject({ ok: false, error: "device_proof_stale" })
  })

  it("refuses a proof signed for another origin, another app, another usage or another time", async () => {
    const k = keyPair()
    const grantId = await granted(k)
    const forged = (over: Parameters<typeof proof>[3], usage: "exchange" | "revoke" = "exchange") => service.exchange({ appId: APP, origin: ORIGIN, body: proof(k, usage, grantId, over) })
    expect(forged({ origin: "http://acme-other.localhost:4711" })).toMatchObject({ ok: false, error: "device_key_mismatch" })
    expect(forged({ appId: OTHER })).toMatchObject({ ok: false, error: "device_key_mismatch" })
    expect(forged({}, "revoke")).toMatchObject({ ok: false, error: "device_key_mismatch" })
    expect(forged({ ts: t - 61_000 })).toMatchObject({ ok: false, error: "device_proof_stale" })
  })

  it("a token is for its app only", async () => {
    const k = keyPair()
    const grantId = await granted(k)
    const a = service.exchange({ appId: APP, origin: ORIGIN, body: proof(k, "exchange", grantId) })
    if (!a.ok) throw new Error(a.error)
    expect(service.verifyToken(a.token)?.appId).toBe(APP)
    expect(service.verifyToken("x".repeat(43))).toBeUndefined()
    expect(service.verifyToken("short")).toBeUndefined()
  })
})

describe("no line written for the owner or the operator reaches this request", () => {
  const OPERATOR: ApprovalRequester = { operator: true }
  const attempt = (fn: () => unknown) => Promise.resolve().then(fn)
  const operatorDemandeur = () => demandeurOfRequester(OPERATOR, () => undefined)

  it("is opened only by the page of its app, with its whole key; that requester opens nothing else", () => {
    const mark = () => mintDeviceGrantMark(() => ({ granted: true }))
    const input = (over: Record<string, unknown> = {}) => ({ kind: APP_DEVICE_GRANT_KIND, title: "t", preview: {}, payload: {}, appId: APP, intake: { operationId: newOperationId(), personal: true as const }, deviceGrantMark: mark(), ...over })
    const device = (appId = APP, deviceId = "a".repeat(64)): ApprovalRequester => ({ appDevice: { appId, deviceId } })
    expect(() => engine.openRequest(input(), OPERATOR)).toThrow(/never by the operator/)
    expect(() => engine.openRequest(input(), { sessionId: "sess_x" })).toThrow(/never by the operator/)
    expect(() => engine.openRequest(input(), device(OTHER))).toThrow(/never by the operator/)
    expect(() => engine.openRequest(input(), device(APP, "a".repeat(12)))).toThrow(/never by the operator/)
    expect(() => engine.openRequest({ kind: "app_tool_call", title: "t", preview: {}, payload: {}, appId: APP }, device())).toThrow(/opens the kind/)
    expect(engine.list()).toEqual([])
  })

  it("the operator, the owner without proof and another key can neither use nor withdraw it", async () => {
    const k = keyPair()
    const r = ask(k)
    if (!r.ok) throw new Error(r.error)
    const payload = engine.getPayload(r.requestId)
    // Withdrawing: not the operator, even with its override, nor another key of the same app.
    await expect(attempt(() => engine.cancel(r.requestId, OPERATOR, { operatorOverride: true }))).rejects.toThrow(/not requested by this caller/)
    await expect(attempt(() => engine.cancel(r.requestId, { appDevice: { appId: APP, deviceId: keyPair().deviceId } }))).rejects.toThrow(/not requested by this caller/)
    expect(engine.get(r.requestId)?.status).toBe("pending")
    const approved = await answer(r.requestId, "approve")
    // An operator's call does not find this yes, and cannot spend it.
    expect(engine.findApprovalForCall({ demandeur: operatorDemandeur(), target: targetOfRecord(approved), payloadHash: approved.payloadHash, subjects: [] })).toBeUndefined()
    expect(engine.findReusable({ demandeur: operatorDemandeur(), target: targetOfRecord(approved), payloadHash: approved.payloadHash, subjects: [], class: "personal" })).toBeUndefined()
    await expect(attempt(() => engine.consume(r.requestId, OPERATOR, payload))).rejects.toThrow(/not requested by this caller/)
    await expect(attempt(() => engine.consume(r.requestId, { sessionId: "sess_any" }, payload))).rejects.toThrow(/not requested by this caller/)
    expect(engine.get(r.requestId)?.status).toBe("approved")
  })

  it("a no it got binds no one else: not the operator's calls, not the owner's lines", async () => {
    const r = ask(keyPair())
    if (!r.ok) throw new Error(r.error)
    const denied = await answer(r.requestId, "deny")
    expect(engine.findRefusal({ demandeur: operatorDemandeur(), target: targetOfRecord(denied), payloadHash: denied.payloadHash })).toBeUndefined()
    expect(engine.findRefusal({ demandeur: demandeurOfRequester({ sessionId: "sess_any" }, () => "operator://someone"), target: targetOfRecord(denied), payloadHash: denied.payloadHash })).toBeUndefined()
  })
})

describe("no rule, delegate, timer, session or other device can answer, consume or withdraw the request", () => {
  const attempt = (fn: () => unknown) => Promise.resolve().then(fn)
  const otherDevice = (): ApprovalRequester => ({ appDevice: { appId: APP, deviceId: keyPair().deviceId } })
  const SESSION: ApprovalRequester = { sessionId: "sess_any" }

  it("a rule: its responders are refused at the opening, and the call it judges never finds the request", async () => {
    const mark = mintDeviceGrantMark(() => ({ granted: true }))
    const k = keyPair()
    expect(() => engine.openRequest({
      kind: APP_DEVICE_GRANT_KIND, title: "t", preview: {}, payload: {}, appId: APP, deviceGrantMark: mark,
      intake: { operationId: newOperationId(), personal: true }, facts: { responders: [{ who: "operator://someone" }], policyRuleId: "defaults:*" } as never,
    }, { appDevice: { appId: APP, deviceId: k.deviceId } })).toThrow(/owner in person/)
    const r = ask(k)
    if (!r.ok) throw new Error(r.error)
    const record = engine.get(r.requestId)!
    expect(record.responders).toBeUndefined()
    for (const requester of [{ operator: true } as const, SESSION]) {
      const demandeur = demandeurOfRequester(requester, () => "operator://someone")
      expect(engine.findApprovalForCall({ demandeur, target: targetOfRecord(record), payloadHash: record.payloadHash, subjects: [] })).toBeUndefined()
    }
  })

  it("a delegate: neither its decision nor a delegated answer touches it", async () => {
    const r = ask(keyPair())
    if (!r.ok) throw new Error(r.error)
    await expect(engine.decideByDelegate(r.requestId, { operator: "operator://someone", sessionId: "sess_d" }, "approve")).rejects.toThrow()
    await expect(engine.decideByDelegate(r.requestId, { operator: "operator://someone", sessionId: "sess_d" }, "deny")).rejects.toThrow()
    const out = await engine.recordDelegatedAnswer({ delegateSessionId: "sess_d", subject: { kind: "harness-permission", id: "perm_x" }, outcome: "allow", approvalIds: [r.requestId] })
    expect(out).toEqual({ cancelled: [], keptOpen: [r.requestId] })
    expect(engine.get(r.requestId)?.status).toBe("pending")
    expect(registry.list(APP)).toEqual([])
  })

  it("a timer: the request lives 5 minutes, then ends with nothing written, and no yes is taken after", async () => {
    const opened = Date.now() - DEVICE_REQUEST_TTL_MS - 1000 // one instant, so the expiry is compared with the time the service saw
    const late = new DeviceGrantService({ registry, engine: () => engine, now: () => opened })
    const r = late.request({ appId: APP, origin: ORIGIN, publicKey: keyPair().publicKey, label: "x" })
    if (!r.ok) throw new Error(r.error)
    expect(Date.parse(engine.get(r.requestId)!.expiresAt!) - opened).toBe(DEVICE_REQUEST_TTL_MS)
    expect(engine.get(r.requestId)?.status).toBe("expired")
    await expect(answer(r.requestId, "approve")).rejects.toThrow()
    expect(registry.list(APP)).toEqual([])
  })

  it("a session and another device: no answer channel, and no consume or withdraw", async () => {
    const r = ask(keyPair())
    if (!r.ok) throw new Error(r.error)
    for (const who of [SESSION, otherDevice()]) {
      await expect(attempt(() => engine.cancel(r.requestId, who))).rejects.toThrow(/not requested by this caller/)
    }
    // A channel a session or a page could reach is not one this request carries: only the owner's own.
    expect(engine.get(r.requestId)?.channels).toEqual([WEB_CLICK_CHANNEL])
    await expect(answer(r.requestId, "approve", "sess_any")).rejects.toThrow(/owner in person/)
    const approved = await answer(r.requestId, "approve")
    const payload = engine.getPayload(r.requestId)
    for (const who of [SESSION, otherDevice()]) {
      await expect(attempt(() => engine.consume(r.requestId, who, payload))).rejects.toThrow(/not requested by this caller/)
    }
    expect(engine.get(approved.id)?.status).toBe("approved")
  })
})

describe("the request is short-lived on disk", () => {
  const approvalsDir = () => join(dir, "approvals")
  /** How a daemon reads its requests at start, this one and the ones before it: the entries of the folder that are not dot entries. */
  const loadedAtStart = () => readdirSync(approvalsDir()).filter(n => !n.startsWith(".") && existsSync(join(approvalsDir(), n, "request.json")))

  it("is written where no loader reads, so a restart closes it and an older daemon never sees it", async () => {
    const r = ask(keyPair())
    if (!r.ok) throw new Error(r.error)
    expect(r.requestId).toMatch(/^apd_[0-9a-f]{20}$/)
    expect(existsSync(join(approvalsDir(), ".ephemeral", r.requestId, "request.json"))).toBe(true)
    expect(existsSync(join(approvalsDir(), r.requestId))).toBe(false)
    expect(loadedAtStart()).not.toContain(r.requestId)
    // An ordinary request of the operator, by contrast, is reloaded.
    const ordinary = engine.request({ kind: "note", title: "n", preview: {}, payload: { a: 1 } }, { operator: true })
    expect(ordinary.id).toMatch(/^apr_/)
    expect(loadedAtStart()).toContain(ordinary.id)

    // A restart: the request is gone, closed, and cannot be answered or exchanged.
    engine.dispose()
    engine = createApprovalsEngine({
      homeDir: approvalsDir(), sessionEvents: createSessionEventBus(), channels: [WEB_CLICK_CHANNEL],
      owner: { channels: [WEB_CLICK_CHANNEL], isOwner: (_c, actor) => actor === "owner" },
    })
    expect(engine.get(r.requestId)).toBeUndefined()
    expect(engine.get(ordinary.id)).toBeDefined()
    await expect(answer(r.requestId, "approve")).rejects.toThrow()
    expect(registry.list(APP)).toEqual([])
  })

  it("its yes signs the payload in that same folder", async () => {
    const k = keyPair()
    const grantId = await granted(k)
    expect(grantId).toMatch(/^[0-9a-f]{32}$/)
    const ids = readdirSync(join(approvalsDir(), ".ephemeral"))
    expect(ids).toHaveLength(1)
    expect(existsSync(join(approvalsDir(), ".ephemeral", ids[0]!, "payload.json"))).toBe(true)
    expect(readdirSync(approvalsDir()).filter(n => n.startsWith("apd_"))).toEqual([])
  })
})
