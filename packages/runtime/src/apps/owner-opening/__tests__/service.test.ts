import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { RENAMED_APPS } from "@agentproto/apps"

import { DurableProofBindings } from "../proof-bindings.js"
import { createOwnerOpening, KEY_TTL_MS, CODE_TTL_MS, HANDOVER_CODE_TTL_MS, type OwnerAuditEntry, type OwnerOpening, type OwnerOpeningRegistry } from "../service.js"
import type { OwnerOpeningSetting } from "../settings.js"
import { newTestTelegramKeys, proofFields, signProof } from "../../../__tests__/helpers/telegram-ed25519-fixture.js"
import type { AgentprotoConfig } from "../../../config/config.js"
import type { IsolationInput } from "../../../http/edge.js"

const BOT = "7000000001"
const OWNER = "42"
const keys = newTestTelegramKeys()
const A = "@acme/notes"
const B = "@acme/ledger"

interface Rig {
  svc: OwnerOpening
  audit: OwnerAuditEntry[]
  setting: { value: OwnerOpeningSetting | "throws" }
  apps: Map<string, NonNullable<ReturnType<OwnerOpeningRegistry["getApp"]>>>
  config: AgentprotoConfig
  clock: { ms: number }
  isolation: { value: IsolationInput | undefined }
  proof(over?: { userId?: number; ageS?: number; bot?: string }): string
}

const on = (over: Partial<Extract<OwnerOpeningSetting, { state: "on" }>> = {}): OwnerOpeningSetting => ({
  state: "on",
  telegramIds: [OWNER],
  telegramBotIds: [BOT],
  closedApps: [],
  ...over,
})

let seq = 0
function rig(proofBindingsPath?: string): Rig {
  const audit: OwnerAuditEntry[] = []
  const config: AgentprotoConfig = {}
  const setting: Rig["setting"] = { value: on() }
  const apps: Rig["apps"] = new Map([[A, {}], [B, {}]])
  const clock = { ms: 1_800_000_000_000 }
  const isolation: Rig["isolation"] = { value: undefined }
  const registry: OwnerOpeningRegistry = { getApp: id => apps.get(id) }
  const svc = createOwnerOpening({
    registry,
    isolation: () => isolation.value,
    readSetting: async () => {
      if (setting.value === "throws") throw new Error("unreadable")
      return setting.value
    },
    // No file behind the injected setting: the switch is absent, and checks asked together keep their order.
    readConfigFile: async () => ({ config, raw: null }),
    now: () => clock.ms,
    audit: e => audit.push(e),
    telegramPublicKey: keys.publicKey,
    proofBindingsPath,
  })
  return {
    svc, audit, setting, apps, clock, isolation, config,
    // A fresh query id each time: two proofs are two proofs (Ed25519 is deterministic, so equal fields would be the very same proof).
    proof: (over = {}) => signProof({ ...proofFields({ authDate: Math.floor(clock.ms / 1000) - (over.ageS ?? 1), userId: over.userId ?? 42 }), query_id: `q${++seq}` }, over.bot ?? BOT, keys),
  }
}

async function open(r: Rig, app = A): Promise<string> {
  const ex = await r.svc.exchange(r.proof(), app, "203.0.113.7")
  if (!ex.ok) throw new Error(`exchange refused: ${ex.error}`)
  const key = await r.svc.redeem(ex.code, app, "203.0.113.7")
  if (!key.ok) throw new Error(`redeem refused: ${key.error}`)
  return key.key
}

describe("owner opening: proof to code", () => {
  it("gives a single-use code of at most 60 s for the first app, and audits the opening", async () => {
    const r = rig()
    const ex = await r.svc.exchange(r.proof(), A, "203.0.113.7")
    expect(ex).toMatchObject({ ok: true, appId: A })
    expect(ex.ok && ex.code).toMatch(/^aoc_[A-Za-z0-9_-]{43}$/)
    expect(ex.ok && ex.expiresAtMs - r.clock.ms).toBeLessThanOrEqual(CODE_TTL_MS)
    expect(r.audit).toEqual([{ ok: true, route: "exchange", appId: A, telegramUserId: OWNER, ip: "203.0.113.7" }])
  })

  it("refuses every opening with the switch off, an empty list, no bot, or a setting that is wrong or unreadable: the same answer whatever the proof and the app", async () => {
    const r = rig()
    for (const value of [{ state: "off" }, { state: "invalid", reason: "x" }, on({ telegramIds: [] }), on({ telegramBotIds: [] }), "throws"] as const) {
      r.setting.value = value as never
      for (const app of [A, "@acme/not-installed"]) {
        for (const proof of [r.proof(), "garbage"]) {
          expect(await r.svc.exchange(proof, app, undefined), `${JSON.stringify(value)} ${app}`).toEqual({ ok: false, error: "no_access" })
        }
      }
    }
  })

  it("refuses a forged, altered, old, future and wrong-bot proof before it says anything about the app", async () => {
    const r = rig()
    const good = r.proof()
    const altered = new URLSearchParams(good)
    altered.set("user", JSON.stringify({ id: 43 }))
    const forged = new URLSearchParams(good)
    forged.set("signature", Buffer.alloc(64, 1).toString("base64url"))
    for (const proof of [altered.toString(), forged.toString(), r.proof({ ageS: 301 }), r.proof({ ageS: -120 }), r.proof({ bot: "7000000009" })]) {
      for (const app of [A, "@acme/not-installed"]) expect(await r.svc.exchange(proof, app, undefined)).toEqual({ ok: false, error: "proof_invalid" })
    }
    expect(r.audit.every(e => !e.ok && e.telegramUserId === undefined)).toBe(true)
  })

  it("refuses an account that is not on the list with the same answer for an app that exists and one that does not", async () => {
    const r = rig()
    const stranger = r.proof({ userId: 77 })
    expect(await r.svc.exchange(stranger, A, undefined)).toEqual({ ok: false, error: "no_access" })
    expect(await r.svc.exchange(stranger, "@acme/not-installed", undefined)).toEqual({ ok: false, error: "no_access" })
  })

  it("tells an unknown app from a refused one only for an accepted account", async () => {
    const r = rig()
    expect(await r.svc.exchange(r.proof(), "@acme/not-installed", undefined)).toEqual({ ok: false, error: "app_unknown" })
    r.setting.value = on({ closedApps: [A] })
    expect(await r.svc.exchange(r.proof(), A, undefined)).toEqual({ ok: false, error: "app_refused" })
    r.setting.value = on()
    r.apps.set(A, { access: { remote: false } })
    expect(await r.svc.exchange(r.proof(), A, undefined)).toEqual({ ok: false, error: "app_refused" })
    r.apps.set(A, {})
    r.isolation.value = { setting: { state: "ok", ids: [A] } }
    expect(await r.svc.exchange(r.proof(), A, undefined)).toEqual({ ok: false, error: "app_refused" })
    r.isolation.value = { setting: { state: "invalid", reason: "x" } }
    expect(await r.svc.exchange(r.proof(), A, undefined)).toEqual({ ok: false, error: "app_refused" })
  })

  it("binds a proof to the first app: the same app again is allowed, another is refused", async () => {
    const r = rig()
    const proof = r.proof()
    expect(await r.svc.exchange(proof, A, undefined)).toMatchObject({ ok: true })
    expect(await r.svc.exchange(proof, A, undefined)).toMatchObject({ ok: true })
    expect(await r.svc.exchange(proof, B, undefined)).toEqual({ ok: false, error: "proof_bound" })
    // Until it expires; after that the proof is refused for its age anyway.
    r.clock.ms += 301_000
    expect(await r.svc.exchange(proof, B, undefined)).toEqual({ ok: false, error: "proof_invalid" })
  })

  it("lets exactly one of two concurrent exchanges for two apps win", async () => {
    const r = rig()
    const proof = r.proof()
    const [x, y] = await Promise.all([r.svc.exchange(proof, A, undefined), r.svc.exchange(proof, B, undefined)])
    expect([x.ok, y.ok].filter(Boolean)).toHaveLength(1)
    const lost = x.ok ? y : x
    expect(lost).toEqual({ ok: false, error: "proof_bound" })
  })

  it("reuses space only at expiry in a full durable binding store", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agentproto-proof-bindings-"))
    try {
      const path = join(dir, "bindings.sqlite")
      const first = new DurableProofBindings(path, 1)
      expect(first.bind("proof-a", A, 2000, 1000)).toBe("bound")

      const restarted = new DurableProofBindings(path, 1)
      expect(restarted.bind("proof-b", B, 3000, 1999)).toBe("full")
      expect(restarted.bind("proof-a", B, 2000, 1999)).toBe("other_app")
      expect(restarted.bind("proof-b", B, 3000, 2000)).toBe("bound")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("does not bind a proof that was refused", async () => {
    const r = rig()
    const proof = r.proof()
    r.apps.delete(A)
    expect(await r.svc.exchange(proof, A, undefined)).toEqual({ ok: false, error: "app_unknown" })
    expect(await r.svc.exchange(proof, B, undefined)).toMatchObject({ ok: true })
  })
})

describe("owner opening: code to key", () => {
  it("gives an opaque key of at most 12 h, once per code", async () => {
    const r = rig()
    const ex = await r.svc.exchange(r.proof(), A, undefined)
    if (!ex.ok) throw new Error("exchange")
    const key = await r.svc.redeem(ex.code, A, undefined)
    expect(key).toMatchObject({ ok: true, appId: A })
    expect(key.ok && key.key).toMatch(/^aok_[A-Za-z0-9_-]{43}$/)
    expect(key.ok && key.expiresAtMs - r.clock.ms).toBeLessThanOrEqual(KEY_TTL_MS)
    expect(await r.svc.redeem(ex.code, A, undefined)).toEqual({ ok: false, error: "code_invalid" })
  })

  it("refuses a code of another app, and burns it", async () => {
    const r = rig()
    const ex = await r.svc.exchange(r.proof(), A, undefined)
    if (!ex.ok) throw new Error("exchange")
    expect(await r.svc.redeem(ex.code, B, undefined)).toEqual({ ok: false, error: "code_invalid" })
    expect(await r.svc.redeem(ex.code, A, undefined)).toEqual({ ok: false, error: "code_invalid" })
  })

  it("refuses an unknown, a made-up and an expired code", async () => {
    const r = rig()
    expect(await r.svc.redeem("aoc_" + "x".repeat(43), A, undefined)).toEqual({ ok: false, error: "code_invalid" })
    const ex = await r.svc.exchange(r.proof(), A, undefined)
    if (!ex.ok) throw new Error("exchange")
    r.clock.ms += CODE_TTL_MS + 1
    expect(await r.svc.redeem(ex.code, A, undefined)).toEqual({ ok: false, error: "code_invalid" })
  })

  it("checks access again at the swap", async () => {
    const r = rig()
    const ex = await r.svc.exchange(r.proof(), A, undefined)
    if (!ex.ok) throw new Error("exchange")
    r.setting.value = on({ telegramIds: ["1"] })
    expect(await r.svc.redeem(ex.code, A, undefined)).toEqual({ ok: false, error: "access_withdrawn" })
  })
})

describe("owner opening: the key, on every call", () => {
  it("accepts a live key for its own app", async () => {
    const r = rig()
    const key = await open(r)
    expect(r.svc.keyLive(key, A)).toBe(true)
    expect(await r.svc.checkKey(key, A)).toEqual({ ok: true, appId: A, telegramUserId: OWNER })
  })

  it("refuses an unknown, made-up and expired key as expired, and a key on another app as such", async () => {
    const r = rig()
    const key = await open(r)
    expect(await r.svc.checkKey("aok_" + "y".repeat(43), A)).toEqual({ ok: false, status: 401, error: "owner_key_expired" })
    expect(await r.svc.checkKey(key, B)).toEqual({ ok: false, status: 403, error: "owner_key_wrong_app" })
    expect(r.svc.keyLive(key, B)).toBe(false)
    r.clock.ms += KEY_TTL_MS + 1
    expect(r.svc.keyLive(key, A)).toBe(false)
    expect(await r.svc.checkKey(key, A)).toEqual({ ok: false, status: 401, error: "owner_key_expired" })
  })

  it("a code is not a key and a key is not a code", async () => {
    const r = rig()
    const ex = await r.svc.exchange(r.proof(), A, undefined)
    if (!ex.ok) throw new Error("exchange")
    expect(r.svc.keyLive(ex.code, A)).toBe(false)
    expect(await r.svc.checkKey(ex.code, A)).toMatchObject({ ok: false, error: "owner_key_expired" })
    const key = await open(r, B)
    expect(await r.svc.redeem(key, B, undefined)).toEqual({ ok: false, error: "code_invalid" })
  })

  it("withdraws access at once, with a code of its own, while the key is live: owner removed, switch off, app closed, access.remote false, isolated, setting unreadable", async () => {
    const withdrawn: Array<[string, (r: Rig) => void]> = [
      ["owner removed", r => { r.setting.value = on({ telegramIds: ["1"] }) }],
      ["switch off", r => { r.setting.value = { state: "off" } }],
      ["app closed", r => { r.setting.value = on({ closedApps: [A] }) }],
      ["access.remote false", r => { r.apps.set(A, { access: { remote: false } }) }],
      ["app removed", r => { r.apps.delete(A) }],
      ["app isolated", r => { r.isolation.value = { setting: { state: "ok", ids: [A] } } }],
      ["isolation setting unreadable", r => { r.isolation.value = { setting: { state: "invalid", reason: "x" } } }],
      ["setting unreadable", r => { r.setting.value = "throws" }],
      ["setting wrong", r => { r.setting.value = { state: "invalid", reason: "x" } }],
    ]
    for (const [name, change] of withdrawn) {
      const r = rig()
      const key = await open(r)
      expect(await r.svc.checkKey(key, A), `${name}: before`).toMatchObject({ ok: true })
      change(r)
      expect(await r.svc.checkKey(key, A), name).toEqual({ ok: false, status: 403, error: "owner_access_withdrawn" })
    }
  })

  it("a key of another account is not made by another account's proof, and each key keeps its own account", async () => {
    const r = rig()
    r.setting.value = on({ telegramIds: [OWNER, "99"] })
    const ex = await r.svc.exchange(r.proof({ userId: 99 }), A, undefined)
    if (!ex.ok) throw new Error("exchange")
    const key = await r.svc.redeem(ex.code, A, undefined)
    if (!key.ok) throw new Error("redeem")
    expect(await r.svc.checkKey(key.key, A)).toMatchObject({ ok: true, telegramUserId: "99" })
    r.setting.value = on({ telegramIds: [OWNER] })
    expect(await r.svc.checkKey(key.key, A)).toMatchObject({ ok: false, error: "owner_access_withdrawn" })
  })
})

describe("owner opening: handover to another page of the same app", () => {
  async function move(r: Rig, key: string, app = A): Promise<{ code: string; expiresAtMs: number }> {
    const h = await r.svc.handover(key, app, "203.0.113.7")
    if (!h.ok) throw new Error(`handover refused: ${h.error}`)
    return { code: h.code, expiresAtMs: h.expiresAtMs }
  }

  it("gives a single-use 30 s code of the same app, accepted on a call after the move, while the old key stays valid until its own end", async () => {
    const r = rig()
    const oldKey = await open(r)
    const h = await r.svc.handover(oldKey, A, "203.0.113.7")
    expect(h).toMatchObject({ ok: true, appId: A })
    expect(h.ok && h.code).toMatch(/^aoc_[A-Za-z0-9_-]{43}$/)
    expect(h.ok && h.expiresAtMs - r.clock.ms).toBeLessThanOrEqual(HANDOVER_CODE_TTL_MS)
    const redeemed = await r.svc.redeem(h.ok ? h.code : "", A, "203.0.113.7")
    expect(redeemed).toMatchObject({ ok: true, appId: A })
    const newKey = redeemed.ok ? redeemed.key : ""
    expect(newKey).toMatch(/^aok_[A-Za-z0-9_-]{43}$/)
    expect(newKey).not.toBe(oldKey)
    expect(await r.svc.checkKey(newKey, A)).toEqual({ ok: true, appId: A, telegramUserId: OWNER })
    expect(await r.svc.checkKey(oldKey, A)).toEqual({ ok: true, appId: A, telegramUserId: OWNER })
    // Redeeming the same code again is refused.
    expect(await r.svc.redeem(h.ok ? h.code : "", A, "203.0.113.7")).toEqual({ ok: false, error: "code_invalid" })
    // The code does not outlive 30 s.
    const k2 = oldKey
    const h2 = await move(r, k2)
    r.clock.ms += HANDOVER_CODE_TTL_MS + 1
    expect(await r.svc.redeem(h2.code, A, "203.0.113.7")).toEqual({ ok: false, error: "code_invalid" })
  })

  it("a code of app A is refused on app B and burned", async () => {
    const r = rig()
    const key = await open(r, A)
    const h = await move(r, key, A)
    expect(await r.svc.redeem(h.code, B, undefined)).toEqual({ ok: false, error: "code_invalid" })
    expect(await r.svc.redeem(h.code, A, undefined)).toEqual({ ok: false, error: "code_invalid" })
  })

  it("never lets a new key outlive the first: a chain of ten moves ends at the same moment", async () => {
    const r = rig()
    const ex = await r.svc.exchange(r.proof(), A, undefined)
    if (!ex.ok) throw new Error("exchange")
    const first = await r.svc.redeem(ex.code, A, undefined)
    if (!first.ok) throw new Error("redeem")
    const firstEnd = first.expiresAtMs
    let key = first.key
    for (let i = 0; i < 10; i++) {
      r.clock.ms += 1000
      const h = await r.svc.handover(key, A, undefined)
      if (!h.ok) throw new Error(`handover ${i}: ${h.error}`)
      const next = await r.svc.redeem(h.code, A, undefined)
      if (!next.ok) throw new Error(`redeem ${i}: ${next.error}`)
      expect(next.expiresAtMs).toBe(firstEnd)
      expect(await r.svc.checkKey(next.key, A)).toMatchObject({ ok: true, appId: A, telegramUserId: OWNER })
      key = next.key
    }
    r.clock.ms = firstEnd
    expect(await r.svc.checkKey(key, A)).toEqual({ ok: false, status: 401, error: "owner_key_expired" })
  })

  it("rechecks access at the handover and again at redeem: withdrawn account, closed app, wrong app, unknown key", async () => {
    const r = rig()
    const key = await open(r)
    const h = await move(r, key)
    r.setting.value = on({ telegramIds: ["1"] })
    expect(await r.svc.redeem(h.code, A, undefined)).toEqual({ ok: false, error: "access_withdrawn" })
    expect(await r.svc.handover(key, A, undefined)).toEqual({ ok: false, status: 403, error: "owner_access_withdrawn" })
    r.setting.value = on({ closedApps: [A] })
    expect(await r.svc.handover(key, A, undefined)).toEqual({ ok: false, status: 403, error: "owner_access_withdrawn" })
    r.setting.value = on()
    expect(await r.svc.handover("aok_" + "z".repeat(43), A, undefined)).toEqual({ ok: false, status: 401, error: "owner_key_expired" })
    expect(await r.svc.handover(key, B, undefined)).toEqual({ ok: false, status: 403, error: "owner_key_wrong_app" })
  })

  it("keeps the mark absent when the opening had no button, and never logs a code or a key", async () => {
    const r = rig()
    const key = await open(r)
    const before = await r.svc.checkKey(key, A)
    expect(before).toEqual({ ok: true, appId: A, telegramUserId: OWNER })
    const h = await move(r, key)
    const redeemed = await r.svc.redeem(h.code, A, "203.0.113.7")
    if (!redeemed.ok) throw new Error(redeemed.error)
    expect(await r.svc.checkKey(redeemed.key, A)).toEqual({ ok: true, appId: A, telegramUserId: OWNER })
    const text = JSON.stringify(r.audit)
    expect(text).not.toContain(h.code)
    expect(text).not.toContain(key)
    expect(text).not.toContain(redeemed.key)
    const line = r.audit.find(e => e.route === "handover" && e.ok)
    expect(line).toMatchObject({ ok: true, route: "handover", appId: A, telegramUserId: OWNER, ip: "203.0.113.7" })
  })
})

describe("owner opening: the audit", () => {
  it("writes one line per opening and per refusal, and none holds a proof, a code or a key", async () => {
    const r = rig()
    const proof = r.proof()
    const ex = await r.svc.exchange(proof, A, "203.0.113.7")
    if (!ex.ok) throw new Error("exchange")
    const key = await r.svc.redeem(ex.code, A, "203.0.113.7")
    if (!key.ok) throw new Error("redeem")
    await r.svc.exchange("garbage", A, "203.0.113.7")
    await r.svc.redeem(ex.code, A, "203.0.113.7")
    expect(r.audit).toHaveLength(4)
    expect(r.audit.map(e => e.ok)).toEqual([true, true, false, false])
    const text = JSON.stringify(r.audit)
    expect(text).not.toContain(ex.code)
    expect(text).not.toContain(key.key)
    expect(text).not.toContain(new URLSearchParams(proof).get("signature")!)
    expect(text).not.toContain(proof)
    // The reason is a fixed word.
    for (const e of r.audit) if (e.reason) expect(e.reason).toMatch(/^[a-z_]+$/)
  })
})

describe("owner launcher grants", () => {
  const C = "@acme/calendar"
  const launcher = { appId: A, origin: "https://launcher.example.com", credentialFile: "/launcher.key", allowedApps: [A, B, C] }

  it("preserves app and launcher proof bindings across restarts while discarding grants and codes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agentproto-proof-bindings-"))
    try {
      const path = join(dir, "bindings.sqlite")
      const first = rig(path)
      first.setting.value = on({ launcher })
      const appProof = first.proof()
      const launcherProof = first.proof()
      const exchange = await first.svc.exchange(appProof, A, undefined)
      const launched = await first.svc.startLauncher(launcherProof, launcher, undefined)
      if (!exchange.ok || !launched.ok) throw new Error("Initial exchange failed")

      const restarted = rig(path)
      restarted.setting.value = on({ launcher })
      expect(await restarted.svc.exchange(appProof, A, undefined)).toMatchObject({ ok: true, appId: A })
      expect(await restarted.svc.exchange(appProof, B, undefined)).toEqual({ ok: false, error: "proof_bound" })
      expect(await restarted.svc.startLauncher(appProof, launcher, undefined)).toEqual({ ok: false, error: "proof_bound" })
      expect(await restarted.svc.startLauncher(launcherProof, launcher, undefined)).toEqual({ ok: false, error: "proof_bound" })
      expect(await restarted.svc.exchange(launcherProof, A, undefined)).toEqual({ ok: false, error: "proof_bound" })
      expect(await restarted.svc.redeem(exchange.code, A, undefined)).toEqual({ ok: false, error: "code_invalid" })
      expect(await restarted.svc.launch(launched.grant, B, launcher, undefined)).toEqual({ ok: false, error: "launcher_grant_invalid" })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("refuses both exchange modes when the binding store is unreadable", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agentproto-proof-bindings-"))
    try {
      const path = join(dir, "bindings.sqlite")
      await writeFile(path, "invalid state", { mode: 0o600 })
      const r = rig(path)
      r.setting.value = on({ launcher })
      expect(await r.svc.exchange(r.proof(), A, undefined)).toEqual({ ok: false, error: "busy" })
      expect(await r.svc.startLauncher(r.proof(), launcher, undefined)).toEqual({ ok: false, error: "busy" })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  async function start(r: Rig) {
    r.setting.value = on({ launcher })
    r.apps.set(C, {})
    const result = await r.svc.startLauncher(r.proof(), launcher, undefined)
    if (!result.ok) throw new Error(result.error)
    return result
  }

  it("opens three allowed apps using ordinary single-use codes and audits each launch", async () => {
    const r = rig()
    const { grant } = await start(r)
    for (const appId of [A, B, C]) {
      const result = await r.svc.launch(grant, appId, launcher, undefined)
      if (!result.ok) throw new Error(result.error)
      expect(result).toMatchObject({ appId, expiresAtMs: r.clock.ms + CODE_TTL_MS })
      expect(await r.svc.redeem(result.code, appId, undefined)).toMatchObject({ ok: true })
      expect(await r.svc.redeem(result.code, appId, undefined)).toEqual({ ok: false, error: "code_invalid" })
    }
    expect(r.audit.filter(event => event.route === "launch").map(event => event.appId)).toEqual([A, B, C])
  })

  it("binds exchanges atomically, rejects replay and refuses either direction across modes", async () => {
    const r = rig()
    r.setting.value = on({ launcher })
    const normal = r.proof()
    await r.svc.exchange(normal, A, undefined)
    expect(await r.svc.startLauncher(normal, launcher, undefined)).toEqual({ ok: false, error: "proof_bound" })

    const launchProof = r.proof()
    const [first, second, ordinary] = await Promise.all([
      r.svc.startLauncher(launchProof, launcher, undefined),
      r.svc.startLauncher(launchProof, launcher, undefined),
      r.svc.exchange(launchProof, A, undefined),
    ])
    expect(first.ok).toBe(true)
    expect(second).toEqual({ ok: false, error: "proof_bound" })
    expect(ordinary).toEqual({ ok: false, error: "proof_bound" })
  })

  it("rechecks the owner, bot and allowed list, and expires with the proof", async () => {
    const r = rig()
    const { grant, expiresAtMs } = await start(r)
    for (const changed of [on({ launcher, telegramIds: [] }), on({ launcher, telegramBotIds: [] }),
      on({ launcher: { ...launcher, allowedApps: [A] } })]) {
      r.setting.value = changed
      expect(await r.svc.launch(grant, B, launcher, undefined)).toEqual({ ok: false, error: "launcher_target_denied" })
    }
    r.setting.value = on({ launcher })
    r.clock.ms = expiresAtMs
    expect(await r.svc.launch(grant, B, launcher, undefined)).toEqual({ ok: false, error: "launcher_grant_invalid" })
  })

  it("refuses a launcher-bound proof in both modes at the exact expiration instant", async () => {
    const r = rig()
    r.setting.value = on({ launcher })
    const signed = r.proof()
    const result = await r.svc.startLauncher(signed, launcher, undefined)
    if (!result.ok) throw new Error(result.error)
    r.clock.ms = result.expiresAtMs
    expect(await r.svc.exchange(signed, A, undefined)).toEqual({ ok: false, error: "proof_invalid" })
    expect(await r.svc.startLauncher(signed, launcher, undefined)).toEqual({ ok: false, error: "proof_invalid" })
  })

  it("rechecks launcher authorization for an already issued app key", async () => {
    const r = rig()
    const { grant } = await start(r)
    const result = await r.svc.launch(grant, B, launcher, undefined)
    if (!result.ok) throw new Error(result.error)
    const key = await r.svc.redeem(result.code, B, undefined)
    if (!key.ok) throw new Error(key.error)
    expect(await r.svc.checkKey(key.key, B)).toMatchObject({ ok: true })
    r.setting.value = on({ launcher: { ...launcher, allowedApps: [A] } })
    expect(await r.svc.checkKey(key.key, B)).toMatchObject({ ok: false, error: "owner_access_withdrawn" })
  })

  it("enforces the session count atomically and the owner rate across grants", async () => {
    const r = rig()
    for (const expected of [10, 10, 0]) {
      const { grant } = await start(r)
      const results = await Promise.all(Array.from({ length: 11 }, () => r.svc.launch(grant, B, launcher, undefined)))
      expect(results.filter(result => result.ok)).toHaveLength(expected)
      expect(results.filter(result => !result.ok).every(result => result.error === "launcher_limit")).toBe(true)
    }
  })
})

describe("the enabled owner link policy", () => {
  it("applies renamed overrides in both directions and warns once for an unmatched key", async () => {
    const [oldId, newId] = Object.entries(RENAMED_APPS)[0]!
    const unknownId = "@example/missing"
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    try {
      for (const [installedId, alias] of [[oldId, newId], [newId, oldId]] as const) {
        const r = rig()
        r.apps.set(installedId, { ui: { linkRoute: "telegram-allowed" } })
        r.config.apps = { linkPolicy: { enabled: true, overrides: { [alias]: "end-to-end-only", [unknownId]: "end-to-end-only" } } }
        for (const id of [installedId, alias]) {
          expect(await r.svc.exchange(r.proof(), id, undefined)).toMatchObject({ ok: false, message: "Open it in the paired browser." })
        }
        r.config.apps.linkPolicy = { enabled: true, overrides: { [alias]: "end-to-end-only", [installedId]: "end-to-end-only" } }
        expect(await r.svc.exchange(r.proof(), installedId, undefined)).toMatchObject({ ok: false })
      }
      expect(warn.mock.calls).toEqual(Array.from({ length: 2 }, () => [expect.stringContaining(unknownId)]))
    } finally {
      warn.mockRestore()
    }
  })

  it("includes a button-mint message only for a link policy refusal", async () => {
    const r = rig()
    const mint = () => r.svc.mintButton({ appId: A, accountId: OWNER, botId: BOT, ttlSeconds: 60 }, undefined)
    Object.assign(r.config, { access: { doors: { telegram: "invalid" } } })
    expect(await mint()).toEqual({ ok: false, status: 503, error: "access_unavailable" })
    delete r.config.access
    r.config.apps = { linkPolicy: { enabled: true } }
    expect(await mint())
      .toEqual({ ok: false, status: 403, error: "access_refused", message: "Open it in the paired browser." })
  })
  it("checks the manifest on exchange, redemption and key use", async () => {
    const r = rig()
    r.config.apps = { linkPolicy: { enabled: true } }
    expect(await r.svc.exchange(r.proof(), A, undefined)).toEqual({
      ok: false, error: "no_access", message: "Open it in the paired browser.",
    })
    r.apps.set(A, { ui: { linkRoute: "telegram-allowed" } })
    const key = await open(r)
    const exchange = await r.svc.exchange(r.proof(), A, undefined)
    if (!exchange.ok) throw new Error(exchange.error)
    r.config.apps.linkPolicy = { enabled: true, overrides: { [A]: "end-to-end-only" } }
    expect(await r.svc.redeem(exchange.code, A, undefined)).toMatchObject({
      ok: false, error: "access_withdrawn", message: "Open it in the paired browser.",
    })
    expect(await r.svc.checkKey(key, A)).toMatchObject({ ok: false, message: "Open it in the paired browser." })
  })
  it("a handover code ends with the key that asked for it, even when access is back before the code is used", async () => {
    const r = rig()
    r.apps.set(A, { ui: { linkRoute: "telegram-allowed" } })
    r.config.apps = { linkPolicy: { enabled: true } }
    const key = await open(r)
    const moved = await r.svc.handover(key, A, undefined)
    if (!moved.ok) throw new Error(moved.error)
    r.config.apps.linkPolicy = { enabled: true, overrides: { [A]: "end-to-end-only" } }
    expect(await r.svc.checkKey(key, A)).toMatchObject({ ok: false })
    r.config.apps.linkPolicy = { enabled: true }
    expect(await r.svc.checkKey(key, A)).toMatchObject({ ok: false, error: "owner_key_expired" })
    expect(await r.svc.redeem(moved.code, A, undefined)).toEqual({ ok: false, error: "access_withdrawn" })
  })
})
