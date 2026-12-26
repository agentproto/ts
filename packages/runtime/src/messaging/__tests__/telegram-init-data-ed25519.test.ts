import { describe, expect, it } from "vitest"

import {
  TELEGRAM_PRODUCTION_PUBLIC_KEY_HEX,
  ed25519PublicKeyFromRaw,
  verifyTelegramProof,
} from "../telegram-init-data-ed25519.js"
import { newTestTelegramKeys, proofFields, signProof } from "../../__tests__/helpers/telegram-ed25519-fixture.js"

const BOT = "7000000001"
const keys = newTestTelegramKeys()
const NOW = 1_800_000_000_000
const opts = { botIds: [BOT], nowMs: NOW, publicKey: keys.publicKey }
const at = (secondsAgo: number) => Math.floor(NOW / 1000) - secondsAgo

describe("Telegram Ed25519 proof", () => {
  it("accepts a fresh proof signed for an accepted bot and names the account, the bot and a stable hash", () => {
    const initData = signProof(proofFields({ authDate: at(10), userId: 42 }), BOT, keys)
    const r = verifyTelegramProof(initData, opts)
    expect(r).toMatchObject({ ok: true, userId: "42", botId: BOT })
    expect(r.ok && r.proofHash).toMatch(/^[0-9a-f]{64}$/)
    expect(r.ok && r.proofHash).toBe((verifyTelegramProof(initData, opts) as { proofHash: string }).proofHash)
  })

  it("accepts any parameter order and extra parameters, and ignores `hash`", () => {
    const fields = { ...proofFields({ authDate: at(1) }), chat_type: "sender", start_param: "x" }
    const initData = signProof(fields, BOT, keys)
    const reordered = [...new URLSearchParams(initData).entries()].reverse().map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&")
    expect(verifyTelegramProof(reordered, opts).ok).toBe(true)
  })

  it("refuses a forged signature, an altered field and a proof of another key", () => {
    const initData = signProof(proofFields({ authDate: at(1) }), BOT, keys)
    const forged = new URLSearchParams(initData)
    forged.set("signature", Buffer.alloc(64, 7).toString("base64url"))
    expect(verifyTelegramProof(forged.toString(), opts)).toEqual({ ok: false, error: "bad_signature" })
    const altered = new URLSearchParams(initData)
    altered.set("user", JSON.stringify({ id: 43 }))
    expect(verifyTelegramProof(altered.toString(), opts)).toEqual({ ok: false, error: "bad_signature" })
    expect(verifyTelegramProof(initData, { ...opts, publicKey: newTestTelegramKeys().publicKey })).toEqual({ ok: false, error: "bad_signature" })
  })

  it("refuses a proof signed for another bot, and any proof when no bot is accepted", () => {
    const initData = signProof(proofFields({ authDate: at(1) }), "7000000002", keys)
    expect(verifyTelegramProof(initData, opts)).toEqual({ ok: false, error: "bad_signature" })
    expect(verifyTelegramProof(signProof(proofFields({ authDate: at(1) }), BOT, keys), { ...opts, botIds: [] })).toEqual({ ok: false, error: "wrong_bot" })
  })

  it("finds the accepted bot among several", () => {
    const initData = signProof(proofFields({ authDate: at(1) }), "7000000002", keys)
    expect(verifyTelegramProof(initData, { ...opts, botIds: [BOT, "7000000002"] })).toMatchObject({ ok: true, botId: "7000000002" })
  })

  it("refuses an old proof, a proof from the far future, and takes a small skew", () => {
    expect(verifyTelegramProof(signProof(proofFields({ authDate: at(301) }), BOT, keys), opts)).toEqual({ ok: false, error: "stale" })
    expect(verifyTelegramProof(signProof(proofFields({ authDate: at(300) }), BOT, keys), opts).ok).toBe(true)
    expect(verifyTelegramProof(signProof(proofFields({ authDate: at(-61) }), BOT, keys), opts)).toEqual({ ok: false, error: "future" })
    expect(verifyTelegramProof(signProof(proofFields({ authDate: at(-30) }), BOT, keys), opts).ok).toBe(true)
  })

  it("refuses a duplicate parameter, even a harmless one, and a signature given twice", () => {
    const good = signProof(proofFields({ authDate: at(1) }), BOT, keys)
    expect(verifyTelegramProof(`${good}&query_id=other`, opts)).toEqual({ ok: false, error: "duplicate_parameter" })
    expect(verifyTelegramProof(`${good}&hash=1`, opts)).toEqual({ ok: false, error: "duplicate_parameter" })
    const sig = new URLSearchParams(good).get("signature")!
    expect(verifyTelegramProof(`${good}&signature=${sig}`, opts)).toEqual({ ok: false, error: "duplicate_parameter" })
  })

  it("gives one hash to a proof whatever the spelling of its signature: the 16 spellings of the last character are refused but the canonical one, and the hash is of the signed text", () => {
    const initData = signProof(proofFields({ authDate: at(1) }), BOT, keys)
    const canonical = new URLSearchParams(initData).get("signature")!
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
    const last = alphabet.indexOf(canonical[canonical.length - 1]!)
    const spellings = Array.from({ length: 16 }, (_, i) => canonical.slice(0, -1) + alphabet[(last & ~15) | i])
    expect(new Set(spellings).size).toBe(16)
    expect(spellings).toContain(canonical)
    // All 16 decode to the same 64 bytes.
    expect(new Set(spellings.map(sp => Buffer.from(sp, "base64url").toString("hex"))).size).toBe(1)
    const hashes = new Set<string>()
    for (const sp of spellings) {
      const p = new URLSearchParams(initData)
      p.set("signature", sp)
      const r = verifyTelegramProof(p.toString(), opts)
      if (sp === canonical) expect(r.ok).toBe(true)
      else expect(r, sp).toEqual({ ok: false, error: "missing_signature" })
      if (r.ok) hashes.add(r.proofHash)
    }
    expect(hashes.size).toBe(1)
  })

  it("refuses a parameter whose key or value holds a line break", () => {
    for (const [key, value] of [["extra", "a\nb=c"], ["ex\ntra", "x"], ["extra", "a\rb"]] as const) {
      const fields = { ...proofFields({ authDate: at(1) }), [key]: value }
      expect(verifyTelegramProof(signProof(fields, BOT, keys), opts), JSON.stringify([key, value])).toEqual({ ok: false, error: "malformed" })
    }
  })

  it("refuses a proof with no signature (there is no HMAC fallback), a short one, and malformed input", () => {
    const withHash = new URLSearchParams(proofFields({ authDate: at(1) }))
    withHash.set("hash", "a".repeat(64))
    expect(verifyTelegramProof(withHash.toString(), opts)).toEqual({ ok: false, error: "missing_signature" })
    const short = new URLSearchParams(signProof(proofFields({ authDate: at(1) }), BOT, keys))
    short.set("signature", "abc")
    expect(verifyTelegramProof(short.toString(), opts)).toEqual({ ok: false, error: "missing_signature" })
    expect(verifyTelegramProof("", opts)).toEqual({ ok: false, error: "malformed" })
    expect(verifyTelegramProof("a".repeat(9000), opts)).toEqual({ ok: false, error: "malformed" })
  })

  it("refuses a proof with no account, or an account that is not a positive integer", () => {
    for (const user of [undefined, "not json", JSON.stringify({ name: "x" }), JSON.stringify({ id: "42" }), JSON.stringify({ id: -1 }), JSON.stringify({ id: 1.5 })]) {
      const fields = proofFields({ authDate: at(1) })
      if (user === undefined) delete fields.user
      else fields.user = user
      expect(verifyTelegramProof(signProof(fields, BOT, keys), opts).ok, String(user)).toBe(false)
    }
  })

  it("refuses an auth_date that is not plain digits", () => {
    for (const authDate of ["", "12.5", "-5", "1e9", "abc"]) {
      const fields = proofFields({ authDate: at(1) })
      fields.auth_date = authDate
      expect(verifyTelegramProof(signProof(fields, BOT, keys), opts).ok, authDate).toBe(false)
    }
  })

  it("holds Telegram's production key as a 32-byte Ed25519 key, and a test key cannot reach it from a setting", () => {
    expect(TELEGRAM_PRODUCTION_PUBLIC_KEY_HEX).toBe("e7bf03a2fa4602af4580703d88dda5bb59f32ed8b02a56c187fe7d34caed242d")
    expect(ed25519PublicKeyFromRaw(Buffer.from(TELEGRAM_PRODUCTION_PUBLIC_KEY_HEX, "hex")).asymmetricKeyType).toBe("ed25519")
    expect(() => ed25519PublicKeyFromRaw(Buffer.alloc(31))).toThrow()
    // With no `publicKey` option the production key judges: a proof signed with a throwaway key fails.
    expect(verifyTelegramProof(signProof(proofFields({ authDate: at(1) }), BOT, keys), { botIds: [BOT], nowMs: NOW })).toEqual({ ok: false, error: "bad_signature" })
  })
})
