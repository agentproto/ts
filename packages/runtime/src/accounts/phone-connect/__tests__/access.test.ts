import { describe, expect, it } from "vitest"

import { EXCHANGE_CODE_TTL_MS, PAGE_KEY_TTL_MS } from "../access.js"
import { BOT, NOW, OWNER, ON, newRig, page } from "./owner-access-support.js"

const OPENING = "op-1"

/** Opens an opening and takes a page to a live key. */
async function connected(rig: ReturnType<typeof newRig>, n = 1, opening = OPENING) {
  if (!rig.access.openingLive(opening)) rig.access.openOpening(opening)
  const ex = await rig.access.exchange({ openingId: opening, pageInstance: page(n), proof: rig.proof() })
  if (!ex.ok) throw new Error(`exchange refused: ${ex.reason}`)
  const rd = await rig.access.redeem({ code: ex.code })
  if (!rd.ok) throw new Error(`redeem refused: ${rd.reason}`)
  return rd
}

describe("owner access: proof, exchange, page key", () => {
  it("a fresh private proof of the paired account gives one code, then a page key that checks out", async () => {
    const rig = newRig()
    rig.access.openOpening(OPENING)
    const ex = await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof: rig.proof() })
    expect(ex).toMatchObject({ ok: true })
    if (!ex.ok) return
    const rd = await rig.access.redeem({ code: ex.code })
    expect(rd).toMatchObject({ ok: true, openingId: OPENING, telegramUserId: OWNER })
    if (!rd.ok) return
    expect(await rig.access.check(rd.key, { openingId: OPENING })).toMatchObject({ ok: true, openingId: OPENING, telegramUserId: OWNER, botId: BOT, pageInstance: page(1) })
  })

  it("refuses a proof signed for another bot", async () => {
    const rig = newRig()
    rig.access.openOpening(OPENING)
    expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof: rig.proof({ botId: "7000000002" }) })).toEqual({ ok: false, reason: "bad_proof" })
  })

  it("refuses another person's proof (a forwarded link opened by someone else)", async () => {
    const rig = newRig()
    rig.access.openOpening(OPENING)
    expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof: rig.proof({ userId: 43 }) })).toEqual({ ok: false, reason: "not_owner" })
  })

  it("refuses a stale proof (more than 5 minutes) and takes one at the edge", async () => {
    const rig = newRig()
    rig.access.openOpening(OPENING)
    expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof: rig.proof({ age: 301 }) })).toEqual({ ok: false, reason: "stale_proof" })
    expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(2), proof: rig.proof({ age: 300 }) })).toMatchObject({ ok: true })
  })

  it("refuses a proof from the future when the host's clock is ahead of the proof's by more than 60 s", async () => {
    const rig = newRig()
    rig.access.openOpening(OPENING)
    expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof: rig.proof({ age: -61 }) })).toEqual({ ok: false, reason: "future_proof" })
    expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(2), proof: rig.proof({ age: -30 }) })).toMatchObject({ ok: true })
    // The clock of the host moving back after a good proof does not revive an old one.
    rig.clock.now = NOW - 10 * 60_000
    expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(3), proof: rig.proof({ age: 5 }) })).toMatchObject({ ok: true })
  })

  it("refuses a proof made in a group, a supergroup or a channel, and takes a private chat", async () => {
    const rig = newRig()
    rig.access.openOpening(OPENING)
    for (const [i, chat_type] of ["group", "supergroup", "channel", "weird"].entries()) {
      expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(10 + i), proof: rig.proof({ extra: { chat_type, chat_instance: "1" } }) }), chat_type).toEqual({ ok: false, reason: "group_chat" })
    }
    for (const [i, chat_type] of ["private", "sender"].entries()) {
      expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(20 + i), proof: rig.proof({ extra: { chat_type } }) }), chat_type).toMatchObject({ ok: true })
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

describe("owner access: a proof is replayed", () => {
  it("serves the same logical page again within the proof's 5 minutes, and refuses it anywhere else", async () => {
    const rig = newRig()
    rig.access.openOpening(OPENING)
    rig.access.openOpening("op-2")
    const proof = rig.proof()
    expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof })).toMatchObject({ ok: true })
    // Same page, same opening: allowed again.
    expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof })).toMatchObject({ ok: true })
    // Another page of the same opening, another opening: refused.
    expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(2), proof })).toEqual({ ok: false, reason: "proof_bound_elsewhere" })
    expect(await rig.access.exchange({ openingId: "op-2", pageInstance: page(1), proof })).toEqual({ ok: false, reason: "proof_bound_elsewhere" })
    // After its 5 minutes it is stale.
    rig.clock.now = NOW + 6 * 60_000
    expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof })).toEqual({ ok: false, reason: "stale_proof" })
  })

  it("a closed opening does not free its proof for a new opening", async () => {
    const rig = newRig()
    rig.access.openOpening(OPENING)
    const proof = rig.proof()
    expect(await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof })).toMatchObject({ ok: true })
    rig.access.closeOpening(OPENING)
    rig.access.openOpening("op-2")
    expect(await rig.access.exchange({ openingId: "op-2", pageInstance: page(1), proof })).toEqual({ ok: false, reason: "proof_bound_elsewhere" })
    // A fresh proof opens the new opening.
    expect(await rig.access.exchange({ openingId: "op-2", pageInstance: page(1), proof: rig.proof({ age: 1 }) })).toMatchObject({ ok: true })
  })
})

describe("owner access: the code and the page key", () => {
  it("the code is single use and lives 60 seconds", async () => {
    const rig = newRig()
    rig.access.openOpening(OPENING)
    const ex = await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof: rig.proof() })
    if (!ex.ok) throw new Error("exchange")
    expect(ex.codeExpiresAtMs).toBe(NOW + EXCHANGE_CODE_TTL_MS)
    expect(await rig.access.redeem({ code: ex.code })).toMatchObject({ ok: true })
    expect(await rig.access.redeem({ code: ex.code })).toEqual({ ok: false, reason: "code_unknown_or_used_or_expired" })

    const late = await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof: rig.proof() })
    if (!late.ok) throw new Error("exchange")
    rig.clock.now = NOW + EXCHANGE_CODE_TTL_MS + 1
    expect(await rig.access.redeem({ code: late.code })).toEqual({ ok: false, reason: "code_unknown_or_used_or_expired" })
    expect(await rig.access.redeem({ code: "pcx_unknown" })).toEqual({ ok: false, reason: "code_unknown_or_used_or_expired" })
  })

  it("the key dies with its opening: an old key (earlier opening) is refused, also against the new opening", async () => {
    const rig = newRig()
    const old = await connected(rig, 1, "op-old")
    expect(await rig.access.check(old.key)).toMatchObject({ ok: true })
    rig.access.closeOpening("op-old")
    expect(await rig.access.check(old.key)).toEqual({ ok: false, reason: "key_unknown_or_expired" })
    const fresh = await connected(rig, 1, "op-new")
    expect(await rig.access.check(fresh.key, { openingId: "op-old" })).toEqual({ ok: false, reason: "opening_closed" })
    expect(await rig.access.check(old.key, { openingId: "op-new" })).toEqual({ ok: false, reason: "key_unknown_or_expired" })
  })

  it("the key lasts at most 30 minutes from the opening, not from the exchange", async () => {
    const rig = newRig()
    rig.access.openOpening(OPENING)
    rig.clock.now = NOW + 25 * 60_000
    const ex = await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof: rig.proof() })
    if (!ex.ok) throw new Error("exchange")
    const rd = await rig.access.redeem({ code: ex.code })
    if (!rd.ok) throw new Error("redeem")
    expect(rd.expiresAtMs).toBe(NOW + PAGE_KEY_TTL_MS)
    rig.clock.now = NOW + 29 * 60_000
    expect(await rig.access.check(rd.key)).toMatchObject({ ok: true })
    rig.clock.now = NOW + PAGE_KEY_TTL_MS
    expect(await rig.access.check(rd.key)).toMatchObject({ ok: false })
    expect(rig.access.openingLive(OPENING)).toBe(false)
  })

  it("two pages of one opening are both authorised and see the same opening; a reloaded page keeps one key", async () => {
    const rig = newRig()
    const a = await connected(rig, 1)
    const b = await connected(rig, 2)
    const ca = await rig.access.check(a.key)
    const cb = await rig.access.check(b.key)
    expect(ca).toMatchObject({ ok: true, openingId: OPENING })
    expect(cb).toMatchObject({ ok: true, openingId: OPENING })
    // Page 1 redeems again (same page, a new code from a fresh proof): its earlier key is dead, page 2 is untouched.
    const again = await connected(rig, 1)
    expect(await rig.access.check(a.key)).toEqual({ ok: false, reason: "key_unknown_or_expired" })
    expect(await rig.access.check(again.key)).toMatchObject({ ok: true })
    expect(await rig.access.check(b.key)).toMatchObject({ ok: true })
  })

  it("an unknown or malformed key is refused", async () => {
    const rig = newRig()
    await connected(rig)
    for (const key of ["", "pck_nope", "aok_other", "x".repeat(300)]) expect(await rig.access.check(key)).toEqual({ ok: false, reason: "key_unknown_or_expired" })
  })
})

describe("owner access: withdrawal while a page is open", () => {
  it("removing the account refuses the next call and the key stays dead when it is put back", async () => {
    const rig = newRig()
    const { key } = await connected(rig)
    expect(await rig.access.check(key)).toMatchObject({ ok: true })
    rig.state.setting = { state: "on", telegramIds: ["99"], telegramBotIds: [BOT] }
    expect(await rig.access.check(key)).toEqual({ ok: false, reason: "access_withdrawn" })
    rig.state.setting = ON
    expect(await rig.access.check(key)).toEqual({ ok: false, reason: "key_unknown_or_expired" })
  })

  it("switching it off, removing the bot, or an unreadable setting refuses the next call", async () => {
    for (const next of [{ state: "off" as const }, { state: "on" as const, telegramIds: [OWNER], telegramBotIds: ["7000000002"] }, { state: "invalid" as const, reason: "x" }]) {
      const rig = newRig()
      const { key } = await connected(rig)
      rig.state.setting = next
      expect(await rig.access.check(key)).toMatchObject({ ok: false })
    }
    const rig = newRig()
    const { key } = await connected(rig)
    rig.state.setting = { state: "off" }
    expect(await rig.access.check(key)).toEqual({ ok: false, reason: "switch_off" })
  })

  it("the withdrawal also reaches a code not yet redeemed", async () => {
    const rig = newRig()
    rig.access.openOpening(OPENING)
    const ex = await rig.access.exchange({ openingId: OPENING, pageInstance: page(1), proof: rig.proof() })
    if (!ex.ok) throw new Error("exchange")
    rig.state.setting = { state: "off" }
    expect(await rig.access.redeem({ code: ex.code })).toEqual({ ok: false, reason: "switch_off" })
  })

  it("the host revokes a key, an account or everything", async () => {
    const rig = newRig()
    const a = await connected(rig, 1)
    const b = await connected(rig, 2)
    rig.access.revokeKey(a.key)
    expect(await rig.access.check(a.key)).toMatchObject({ ok: false })
    expect(await rig.access.check(b.key)).toMatchObject({ ok: true })
    rig.access.revokeAccount(OWNER)
    expect(await rig.access.check(b.key)).toMatchObject({ ok: false })
    const c = await connected(rig, 3)
    rig.access.revokeAll()
    expect(await rig.access.check(c.key)).toMatchObject({ ok: false })
    expect(rig.access.openingLive(OPENING)).toBe(false)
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
