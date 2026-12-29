import { describe, expect, it } from "vitest"

import { GENERIC_REFUSAL, PAGE_KEY_TTL_MS, publicRefusal } from "../access.js"
import { BOT, NOW, OWNER, ON, newRig, page } from "./owner-access-support.js"

const OPENING = "op-1"

/** Opens an opening (once) and takes a page to a live key with a fresh proof. */
async function connected(rig: ReturnType<typeof newRig>, n = 1, opening = OPENING) {
  if (!rig.access.openingLive(opening)) rig.access.openOpening(opening)
  const ex = await rig.access.exchange({ openingId: opening, pageInstance: page(n), proof: rig.proof() })
  if (!ex.ok) throw new Error(`exchange refused: ${ex.reason}`)
  return ex
}

describe("owner access: proof and page key", () => {
  it("a fresh private proof of the paired account gives a page key that checks out, at once, no code between", async () => {
    const rig = newRig()
    rig.access.openOpening(OPENING)
    const ex = await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof: rig.proof() })
    expect(ex).toMatchObject({ ok: true, openingId: OPENING, telegramUserId: OWNER, expiresAtMs: NOW + PAGE_KEY_TTL_MS })
    if (!ex.ok) return
    expect(Object.keys(ex).sort()).toEqual(["expiresAtMs", "key", "ok", "openingId", "telegramUserId"])
    expect(await rig.access.check(ex.key, { openingId: OPENING })).toMatchObject({ ok: true, openingId: OPENING, telegramUserId: OWNER, botId: BOT, pageInstance: page(1) })
  })

  it("refuses a proof signed for another bot", async () => {
    const rig = newRig()
    rig.access.openOpening(OPENING)
    expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof: rig.proof({ botId: "7000000002" }) })).toEqual({ ok: false, reason: "bad_proof" })
  })

  it("refuses another person's proof internally as not_owner, and tells the phone one generic refusal", async () => {
    const rig = newRig()
    rig.access.openOpening(OPENING)
    const other = await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof: rig.proof({ userId: 43 }) })
    expect(other).toEqual({ ok: false, reason: "not_owner" })
    const stale = await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof: rig.proof({ age: 400 }) })
    if (other.ok || stale.ok) throw new Error("expected refusals")
    expect(publicRefusal(other)).toEqual(GENERIC_REFUSAL)
    expect(publicRefusal(stale)).toEqual(publicRefusal(other))
    expect(JSON.stringify(publicRefusal(other))).not.toMatch(/owner|stale|proof/)
  })

  it("refuses a stale proof (more than 5 minutes) and takes one at the edge", async () => {
    const rig = newRig()
    rig.access.openOpening(OPENING)
    expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof: rig.proof({ age: 301 }) })).toEqual({ ok: false, reason: "stale_proof" })
    expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(2), proof: rig.proof({ age: 59 }) })).toMatchObject({ ok: true })
  })

  it("refuses a proof from the future by more than 60 s, and takes 30 s", async () => {
    const rig = newRig()
    rig.access.openOpening(OPENING)
    expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof: rig.proof({ age: -61 }) })).toEqual({ ok: false, reason: "future_proof" })
    expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(2), proof: rig.proof({ age: -30 }) })).toMatchObject({ ok: true })
  })

  it("refuses a proof made in a group, supergroup, channel, any other chat_type, or carrying a chat or a receiver; takes private, sender and none", async () => {
    const rig = newRig()
    rig.access.openOpening(OPENING)
    const refused: Record<string, string>[] = [
      { chat_type: "group", chat_instance: "1" }, { chat_type: "supergroup" }, { chat_type: "channel" }, { chat_type: "weird" },
      { chat: JSON.stringify({ id: -100, type: "group", title: "g" }) }, { receiver: JSON.stringify({ id: 7 }) },
      { chat_type: "private", chat: JSON.stringify({ id: -100, type: "supergroup" }) }, { chat_type: "sender", receiver: JSON.stringify({ id: 7 }) },
    ]
    for (const [i, extra] of refused.entries()) {
      expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(10 + i), proof: rig.proof({ extra }) }), JSON.stringify(extra)).toEqual({ ok: false, reason: "group_chat" })
    }
    for (const [i, extra] of ([{ chat_type: "private" }, { chat_type: "sender" }, {}] as Record<string, string>[]).entries()) {
      expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(30 + i), proof: rig.proof({ extra }) }), JSON.stringify(extra)).toMatchObject({ ok: true })
    }
  })

  it("refuses everything when the setting is off, invalid or unreadable, and when the opening is unknown", async () => {
    const rig = newRig({ setting: { state: "off" } })
    rig.access.openOpening(OPENING)
    expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof: rig.proof() })).toEqual({ ok: false, reason: "switch_off" })
    rig.state.setting = { state: "invalid", reason: "x" }
    expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof: rig.proof() })).toEqual({ ok: false, reason: "switch_off" })
    const broken = newRig({ readSetting: async () => { throw new Error("boom") } })
    broken.access.openOpening(OPENING)
    expect(await broken.access.exchange({ openingId: OPENING, pageInstance: page(1), proof: broken.proof() })).toEqual({ ok: false, reason: "switch_off" })
    const rig2 = newRig()
    expect(await rig2.access.exchange({ openingId: "nope", pageInstance: page(1), proof: rig2.proof() })).toEqual({ ok: false, reason: "opening_closed" })
    rig2.access.openOpening(OPENING)
    expect(await rig2.access.exchange({ openingId: OPENING, pageInstance: "short", proof: rig2.proof() })).toEqual({ ok: false, reason: "bad_instance" })
  })
})

describe("owner access: a proof is tied to its opening", () => {
  it("refuses a proof dated before the opening (beyond 60 s), takes one within the tolerance", async () => {
    const rig = newRig()
    rig.clock.now = NOW + 4 * 60_000 // the opening happens 4 minutes after "now"
    rig.access.openOpening(OPENING)
    // Dated at NOW: 240 s before the opening, though still within its own 5 minutes.
    const early = rig.proof({ age: 4 * 60 + 1 })
    expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof: early })).toEqual({ ok: false, reason: "proof_before_opening" })
    expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(2), proof: rig.proof({ age: 59 }) })).toMatchObject({ ok: true })
    expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(3), proof: rig.proof({ age: 61 }) })).toEqual({ ok: false, reason: "proof_before_opening" })
  })

  it("never reopens an identifier that was closed (explicitly or by the 30 minutes)", async () => {
    const rig = newRig()
    expect(rig.access.openOpening(OPENING)).toMatchObject({ ok: true })
    expect(rig.access.openOpening(OPENING)).toEqual({ ok: false })
    rig.access.closeOpening(OPENING)
    expect(rig.access.openOpening(OPENING)).toEqual({ ok: false })
    expect(rig.access.openOpening("op-2")).toMatchObject({ ok: true })
    rig.clock.now = NOW + PAGE_KEY_TTL_MS
    expect(rig.access.openingLive("op-2")).toBe(false)
    expect(rig.access.openOpening("op-2")).toEqual({ ok: false })
  })

  it("serves the same logical page again within the proof's 5 minutes, and refuses it anywhere else", async () => {
    const rig = newRig()
    rig.access.openOpening(OPENING)
    rig.access.openOpening("op-2")
    const proof = rig.proof()
    expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof })).toMatchObject({ ok: true })
    expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof })).toMatchObject({ ok: true })
    expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(2), proof })).toEqual({ ok: false, reason: "proof_bound_elsewhere" })
    expect(await rig.access.exchange({ openingId: "op-2", pageInstance: page(1), proof })).toEqual({ ok: false, reason: "proof_bound_elsewhere" })
    rig.clock.now = NOW + 6 * 60_000
    expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof })).toEqual({ ok: false, reason: "stale_proof" })
  })

  it("a closed opening does not free its proof for a new opening; a proof made after it does", async () => {
    const rig = newRig()
    rig.access.openOpening(OPENING)
    const proof = rig.proof()
    expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof })).toMatchObject({ ok: true })
    rig.access.closeOpening(OPENING)
    rig.access.openOpening("op-2")
    expect(await rig.access.exchange({ openingId: "op-2", pageInstance: page(1), proof })).toEqual({ ok: false, reason: "proof_bound_elsewhere" })
    expect(await rig.access.exchange({ openingId: "op-2", pageInstance: page(1), proof: rig.proof({ age: 1 }) })).toMatchObject({ ok: true })
  })
})

describe("owner access: the page key", () => {
  it("dies with its opening: an old key is refused, also against the new opening", async () => {
    const rig = newRig()
    const old = await connected(rig, 1, "op-old")
    expect(await rig.access.check(old.key, { openingId: "op-old" })).toMatchObject({ ok: true })
    rig.access.closeOpening("op-old")
    expect(await rig.access.check(old.key, { openingId: "op-old" })).toEqual({ ok: false, reason: "key_unknown_or_expired" })
    const fresh = await connected(rig, 1, "op-new")
    expect(await rig.access.check(fresh.key, { openingId: "op-old" })).toEqual({ ok: false, reason: "opening_closed" })
    expect(await rig.access.check(old.key, { openingId: "op-new" })).toEqual({ ok: false, reason: "key_unknown_or_expired" })
  })

  it("needs the opening id in every check: absent or wrong is refused and drops the key", async () => {
    const rig = newRig()
    const { key } = await connected(rig)
    expect(await rig.access.check(key, {} as never)).toEqual({ ok: false, reason: "opening_closed" })
    expect(await rig.access.check(key, { openingId: OPENING })).toEqual({ ok: false, reason: "key_unknown_or_expired" })
    const second = await connected(rig, 2)
    expect(await rig.access.check(second.key, { openingId: "other" })).toEqual({ ok: false, reason: "opening_closed" })
  })

  it("lasts at most 30 minutes from the opening, not from the exchange", async () => {
    const rig = newRig()
    rig.access.openOpening(OPENING)
    rig.clock.now = NOW + 25 * 60_000
    const ex = await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof: rig.proof() })
    if (!ex.ok) throw new Error("exchange")
    expect(ex.expiresAtMs).toBe(NOW + PAGE_KEY_TTL_MS)
    rig.clock.now = NOW + 29 * 60_000
    expect(await rig.access.check(ex.key, { openingId: OPENING })).toMatchObject({ ok: true })
    rig.clock.now = NOW + PAGE_KEY_TTL_MS
    expect(await rig.access.check(ex.key, { openingId: OPENING })).toMatchObject({ ok: false })
    expect(rig.access.openingLive(OPENING)).toBe(false)
  })

  it("also ends on the monotonic clock: setting the wall clock back extends nothing", async () => {
    const rig = newRig()
    const { key } = await connected(rig)
    rig.clock.now = NOW - 60 * 60_000 // the wall clock is moved back an hour
    rig.mono.now += PAGE_KEY_TTL_MS
    expect(await rig.access.check(key, { openingId: OPENING })).toMatchObject({ ok: false })
    expect(rig.access.openingLive(OPENING)).toBe(false)
  })

  it("two pages of one opening are both authorised on the same opening; a reloaded page keeps one key", async () => {
    const rig = newRig()
    const a = await connected(rig, 1)
    const b = await connected(rig, 2)
    expect(await rig.access.check(a.key, { openingId: OPENING })).toMatchObject({ ok: true, openingId: OPENING })
    expect(await rig.access.check(b.key, { openingId: OPENING })).toMatchObject({ ok: true, openingId: OPENING })
    const again = await connected(rig, 1)
    expect(await rig.access.check(a.key, { openingId: OPENING })).toEqual({ ok: false, reason: "key_unknown_or_expired" })
    expect(await rig.access.check(again.key, { openingId: OPENING })).toMatchObject({ ok: true })
    expect(await rig.access.check(b.key, { openingId: OPENING })).toMatchObject({ ok: true })
  })

  it("an unknown or malformed key is refused", async () => {
    const rig = newRig()
    await connected(rig)
    for (const key of ["", "pck_nope", "aok_other", "x".repeat(300)]) expect(await rig.access.check(key, { openingId: OPENING })).toEqual({ ok: false, reason: "key_unknown_or_expired" })
  })
})

describe("owner access: withdrawal and burnt proofs", () => {
  it("removing the account refuses the next call and the key stays dead when it is put back", async () => {
    const rig = newRig()
    const { key } = await connected(rig)
    rig.state.setting = { state: "on", telegramIds: ["99"], telegramBotIds: [BOT] }
    expect(await rig.access.check(key, { openingId: OPENING })).toEqual({ ok: false, reason: "access_withdrawn" })
    rig.state.setting = ON
    expect(await rig.access.check(key, { openingId: OPENING })).toEqual({ ok: false, reason: "key_unknown_or_expired" })
  })

  it("a withdrawal and a put-back with no call in between cuts nothing (documented), revokeAccount does", async () => {
    const rig = newRig()
    const { key } = await connected(rig)
    rig.state.setting = { state: "off" }
    rig.state.setting = ON
    expect(await rig.access.check(key, { openingId: OPENING })).toMatchObject({ ok: true })
    rig.access.revokeAccount(OWNER)
    expect(await rig.access.check(key, { openingId: OPENING })).toMatchObject({ ok: false })
  })

  it("switching it off, removing the bot, or an invalid setting refuses the next call", async () => {
    for (const next of [{ state: "off" as const }, { state: "on" as const, telegramIds: [OWNER], telegramBotIds: ["7000000002"] }, { state: "invalid" as const, reason: "x" }]) {
      const rig = newRig()
      const { key } = await connected(rig)
      rig.state.setting = next
      expect(await rig.access.check(key, { openingId: OPENING })).toMatchObject({ ok: false })
    }
  })

  it("revokeKey burns the proof that opened the page: the same page cannot come back with it", async () => {
    const rig = newRig()
    rig.access.openOpening(OPENING)
    const proof = rig.proof()
    const ex = await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof })
    if (!ex.ok) throw new Error("exchange")
    rig.access.revokeKey(ex.key)
    expect(await rig.access.check(ex.key, { openingId: OPENING })).toMatchObject({ ok: false })
    expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof })).toEqual({ ok: false, reason: "revoked" })
    // A fresh proof is another gesture.
    expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof: rig.proof() })).toMatchObject({ ok: true })
  })

  it("revokeKey burns every proof that opened that page of that opening, not only the last one", async () => {
    const rig = newRig()
    rig.access.openOpening(OPENING)
    const first = rig.proof()
    const second = rig.proof()
    await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof: first })
    const ex = await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof: second })
    if (!ex.ok) throw new Error("exchange")
    const other = await rig.access.exchange({ openingId: OPENING, pageInstance: page(2), proof: rig.proof() })
    if (!other.ok) throw new Error("exchange")
    rig.access.revokeKey(ex.key)
    expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof: first })).toEqual({ ok: false, reason: "revoked" })
    expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof: second })).toEqual({ ok: false, reason: "revoked" })
    // Another page of the same opening is not touched.
    expect(await rig.access.check(other.key, { openingId: OPENING })).toMatchObject({ ok: true })
  })

  it("revokeKey still burns the page's proofs when the key was already dropped or superseded", async () => {
    const rig = newRig()
    rig.access.openOpening(OPENING)
    const proof = rig.proof()
    const first = await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof })
    if (!first.ok) throw new Error("exchange")
    // A reload supersedes the first key.
    const second = await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof })
    if (!second.ok) throw new Error("exchange")
    rig.access.revokeKey(first.key)
    expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof })).toEqual({ ok: false, reason: "revoked" })

    // A check that dropped the key (access withdrawn) does not stop its revocation from burning the proof.
    const rig2 = newRig()
    rig2.access.openOpening(OPENING)
    const p2 = rig2.proof()
    const k = await rig2.access.exchange({ openingId: OPENING, pageInstance: page(1), proof: p2 })
    if (!k.ok) throw new Error("exchange")
    rig2.state.setting = { state: "off" }
    expect(await rig2.access.check(k.key, { openingId: OPENING })).toMatchObject({ ok: false })
    rig2.state.setting = ON
    rig2.access.revokeKey(k.key)
    expect(await rig2.access.exchange({ openingId: OPENING, pageInstance: page(1), proof: p2 })).toEqual({ ok: false, reason: "revoked" })
  })

  it("a page that reloads too often is refused rather than a key forgotten: the first key still burns the page", async () => {
    const rig = newRig()
    rig.access.openOpening(OPENING)
    const proof = rig.proof()
    const first = await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof })
    if (!first.ok) throw new Error("exchange")
    let refusedAt = 0
    for (let i = 2; i <= 200; i++) {
      const r = await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof })
      if (!r.ok) { expect(r).toEqual({ ok: false, reason: "table_full" }); refusedAt = i; break }
    }
    expect(refusedAt).toBeGreaterThan(1)
    rig.access.revokeKey(first.key)
    expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof })).toEqual({ ok: false, reason: "revoked" })
  })

  it("the audit line of a revokeKey names the account even when the key is already gone", async () => {
    const rig = newRig()
    rig.access.openOpening(OPENING)
    const proof = rig.proof()
    const first = await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof })
    if (!first.ok) throw new Error("exchange")
    await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof })
    rig.access.revokeKey(first.key)
    expect(rig.lines.map(l => JSON.parse(l)).filter(e => e.action === "revoke")).toContainEqual({ action: "revoke", ok: true, telegramUserId: OWNER })
  })

  it("revokeKey with an older key of a page also cuts the key the page holds now", async () => {
    const rig = newRig()
    rig.access.openOpening(OPENING)
    const proof = rig.proof()
    const older = await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof })
    const current = await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof })
    if (!older.ok || !current.ok) throw new Error("exchange")
    rig.access.revokeKey(older.key)
    expect(await rig.access.check(current.key, { openingId: OPENING })).toMatchObject({ ok: false })
  })

  it("an opening id is never reopened, even after many openings: a full tombstone table refuses new openings instead of forgetting", async () => {
    const rig = newRig()
    for (let i = 0; i < 70_000; i++) {
      const id = `op-${i}`
      if (!rig.access.openOpening(id).ok) { expect(i).toBeGreaterThan(60_000); break }
      rig.access.closeOpening(id)
    }
    expect(rig.access.openOpening("op-0")).toEqual({ ok: false })
  })

  it("revokeAccount burns every proof of the account until it expires, even after the account is allowed again", async () => {
    const rig = newRig()
    rig.access.openOpening(OPENING)
    const proof = rig.proof()
    expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof })).toMatchObject({ ok: true })
    rig.access.revokeAccount(OWNER)
    expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof })).toEqual({ ok: false, reason: "revoked" })
    rig.clock.now = NOW + 6 * 60_000
    rig.access.openOpening("op-2")
    expect(await rig.access.exchange({ openingId: "op-2", pageInstance: page(1), proof: rig.proof() })).toMatchObject({ ok: true })
  })

  it("revokeAll kills every key and burns the proofs", async () => {
    const rig = newRig()
    rig.access.openOpening(OPENING)
    const proof = rig.proof()
    const ex = await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof })
    if (!ex.ok) throw new Error("exchange")
    rig.access.revokeAll()
    expect(await rig.access.check(ex.key, { openingId: OPENING })).toMatchObject({ ok: false })
    expect(rig.access.openingLive(OPENING)).toBe(false)
    expect(rig.access.openOpening(OPENING)).toEqual({ ok: false })
  })

  it("burnProof burns a proof that was never used here, and the door's later exchange of it is refused", async () => {
    const rig = newRig()
    rig.access.openOpening(OPENING)
    const proof = rig.proof()
    expect(await rig.access.burnProof(proof)).toBe(true)
    expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof })).toEqual({ ok: false, reason: "revoked" })
  })

  it("burnProof also burns a proof a little ahead of the clock, and counts a dead proof as burnt", async () => {
    const rig = newRig()
    rig.access.openOpening(OPENING)
    const ahead = rig.proof({ age: -90 })
    expect(await rig.access.burnProof(ahead)).toBe(true)
    rig.clock.now = NOW + 60_000
    expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof: ahead })).toEqual({ ok: false, reason: "revoked" })
    expect(await rig.access.burnProof(rig.proof({ age: 900 }))).toBe(true)
    expect(await rig.access.burnProof("garbage")).toBe(true)
  })

  it("burnProof says false when it cannot tell (setting off)", async () => {
    const rig = newRig({ setting: { state: "off" } })
    expect(await rig.access.burnProof(rig.proof())).toBe(false)
  })

  it("a verifier that throws leaves burnProof false and carries nothing", async () => {
    const rig = newRig({ verifyProof: () => { throw new Error("PLANTED") } })
    expect(await rig.access.burnProof("x")).toBe(false)
  })
})

describe("owner access: the interface stays free of the door", () => {
  it("imports nothing from address, gate or listener", async () => {
    const { readFileSync } = await import("node:fs")
    const { dirname, join } = await import("node:path")
    const { fileURLToPath } = await import("node:url")
    const dir = join(dirname(fileURLToPath(import.meta.url)), "..")
    for (const file of ["access.ts", "audit.ts", "settings.ts"]) {
      const source = readFileSync(join(dir, file), "utf8")
      const imports = [...source.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map(m => m[1] as string)
      expect(imports.filter(i => /(^|\/)(address|gate|listener)(\.js)?$/.test(i)), file).toEqual([])
    }
  })
})
