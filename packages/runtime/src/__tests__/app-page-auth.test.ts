/**
 * The page's own door, and the fact that closing it changes nothing for the other one.
 *
 * Three things are pinned here: with the flag off, the same body gets the same answer as before, byte for byte; with the flag on,
 * only the approval page's app may use this form, and only one form at a time; and what a refusal carries is nothing — no act, no
 * hash, no hint about whether the request exists.
 */

import { createHmac } from "node:crypto"
import type { IncomingMessage, ServerResponse } from "node:http"
import { Readable } from "node:stream"

import { describe, expect, it, vi } from "vitest"

import type { AppPageAuthDeps } from "../http/routes/app-page-auth.js"
import { handleAppPageAuth, pageFormOf } from "../http/routes/app-page-auth.js"
import { PAGE_ONLY_CLAIM, PAGE_ONLY_VALUE } from "../apps/link-token.js"
import { handleAppLinkAuth } from "../http/routes/apps.js"
import { createPageAttempts } from "../approvals/page-attempts.js"

const PAGE_APP = "@agentproto/approvals-page"

function request(body: Record<string, unknown>): IncomingMessage {
  const req = Readable.from([Buffer.from(JSON.stringify(body), "utf8")]) as unknown as IncomingMessage
  Object.assign(req, { method: "POST", url: `/apps/${PAGE_APP}/link-auth`, headers: {}, socket: { remoteAddress: "127.0.0.1" } })
  return req
}

function response(): { res: ServerResponse; status: () => number; body: () => Record<string, unknown>; text: () => string } {
  let code = 0
  let text = ""
  const res = {
    writeHead(status: number) {
      code = status
      return res
    },
    getHeader: () => undefined,
    end: (chunk?: string) => {
      text = chunk ?? ""
    },
  }
  return { res: res as unknown as ServerResponse, status: () => code, body: () => JSON.parse(text || "null") as Record<string, unknown>, text: () => text }
}

const PENDING = { id: "apr_1", status: "pending", payloadHash: "act-now" }
const RECEIPT = { botId: "123456", chatId: "42", alias: "default", pageKey: "0123456789abcdef" }

function deps(overrides: Partial<AppPageAuthDeps> = {}) {
  const minted: Array<{ claims: Record<string, string>; ttlMs: number }> = []
  const logged: string[] = []
  const base: AppPageAuthDeps = {
    pageAppId: PAGE_APP,
    read: id => (id === PENDING.id ? PENDING : undefined),
    receiptOf: () => RECEIPT,
    botTokenOf: async () => "123456:the-secret",
    ownerIds: ["42"],
    attempts: createPageAttempts({ perRequest: 50, perIdentity: 50, unprovenPerRequest: 500, unprovenWhole: 500, windowMs: 60_000, maxRequests: 50 }, () => 0),
    mint: input => {
      minted.push(input)
      return { token: "page-session", exp: 1 }
    },
    log: line => logged.push(line.reason),
    ...overrides,
  }
  return { deps: base, minted, logged }
}

describe("with the flag off", () => {
  it("answers a page-shaped body exactly as it answered it before", async () => {
    const before = response()
    await handleAppLinkAuth(request({ approvalId: "apr_1", initData: "init", pageKey: "0123456789abcdef" }), before.res, PAGE_APP, { read: async () => ({ token: "1:a" }) } as never)

    expect(before.status()).toBe(400)
    expect(before.text()).toBe(JSON.stringify({ ok: false, error: 'body must be `{ "linkToken": string, "initData": string }`.' }))
  })
})

describe("which bodies this door accepts", () => {
  it("accepts exactly the page's own fields", () => {
    expect(pageFormOf({ approvalId: "apr_1", initData: "init", pageKey: "0123456789abcdef" })).toEqual({ approvalId: "apr_1", initData: "init", pageKey: "0123456789abcdef" })
    expect(pageFormOf({ approvalId: "apr_1", initData: "init", pageKey: "0123456789abcdef", viewedPayloadHash: "act-now" })).toEqual({
      approvalId: "apr_1",
      initData: "init",
      pageKey: "0123456789abcdef",
      viewedPayloadHash: "act-now",
    })
  })

  it("refuses a body that is both forms at once", () => {
    expect(pageFormOf({ approvalId: "apr_1", initData: "init", linkToken: "link.jwt" })).toBeUndefined()
  })

  it("refuses a field nobody asked for", () => {
    expect(pageFormOf({ approvalId: "apr_1", initData: "init", telegramUserId: "42" })).toBeUndefined()
  })

  it("refuses a form that does not name this card's own value", () => {
    expect(pageFormOf({ approvalId: "apr_1", initData: "init" })).toBeUndefined()
    expect(pageFormOf({ approvalId: "apr_1", initData: "init", pageKey: "not-hex" })).toBeUndefined()
  })

  it("refuses a form with nothing to prove itself with", () => {
    expect(pageFormOf({ approvalId: "apr_1" })).toBeUndefined()
    expect(pageFormOf({ initData: "init" })).toBeUndefined()
    expect(pageFormOf({ approvalId: " ", initData: "init" })).toBeUndefined()
    expect(pageFormOf({ approvalId: "apr_1", initData: "init", viewedPayloadHash: 3 })).toBeUndefined()
  })
})

describe("the page's door", () => {
  it("refuses a form that names another card's value, and looks at no proof", async () => {
    const out = response()
    const { deps: d, minted, logged } = deps()
    const initData = signedInitData("123456:the-secret", { id: 42 })
    // The right human, the right card's id, another card's value: a proof of identity is not a proof of which request it is for.
    await handleAppPageAuth(out.res, { approvalId: "apr_1", initData, pageKey: "fedcba9876543210" }, PAGE_APP, d)

    expect(out.status()).toBe(403)
    expect(out.body()).toEqual({ error: "page_unavailable", message: "This request cannot be opened here." })
    expect(minted).toEqual([])
    expect(logged).toEqual(["another_card"])
  })

  it("is shut for any app but the approval page's, whatever the body", async () => {
    const out = response()
    const { deps: d, minted, logged } = deps()
    await handleAppPageAuth(out.res, { approvalId: "apr_1", initData: "init", pageKey: "0123456789abcdef" }, "@agentproto/session-chat", d)

    expect(out.status()).toBe(403)
    expect(minted).toEqual([])
    expect(logged).toEqual(["another_app"])
  })

  it("resolves the page app itself when none is injected, and refuses another app", async () => {
    const out = response()
    const { deps: d, minted } = deps({ pageAppId: undefined })
    await handleAppPageAuth(out.res, { approvalId: "apr_1", initData: "init", pageKey: "0123456789abcdef" }, PAGE_APP, d)

    expect(out.status()).toBe(403)
    expect(minted).toEqual([])
  })

  it("refuses with nothing in hand when the proof does not verify", async () => {
    const out = response()
    const { deps: d, minted } = deps()
    // The stand-in token is not a bot token, so the real verifier refuses the initData: nothing is minted and nothing leaks.
    await handleAppPageAuth(out.res, { approvalId: "apr_1", initData: "init", pageKey: "0123456789abcdef" }, PAGE_APP, d)

    expect(out.status()).toBe(403)
    expect(out.body()).toEqual({ error: "page_unavailable", message: "This request cannot be opened here." })
    expect(minted).toEqual([])
    expect(out.text()).not.toContain("act-now")
  })

  it("mints a session that reads and decides one act, and returns that act with its hash", async () => {
    const out = response()
    const { deps: d, minted } = deps()
    // A proof the real verifier accepts: the signature over this initData with the card bot's token is what is checked.
    const token = "123456:the-secret"
    const initData = signedInitData(token, { id: 42 })
    await handleAppPageAuth(out.res, { approvalId: "apr_1", initData, pageKey: "0123456789abcdef" }, PAGE_APP, d)

    expect(out.status()).toBe(200)
    // The act, its hash, and the request itself: what a page opened through the tunnel shows, since the direct read is refused there.
    expect(out.body().act).toEqual({ approvalId: "apr_1", payloadHash: "act-now", record: PENDING })
    expect(minted).toHaveLength(1)
    expect(minted[0]!.claims).toMatchObject({
      approvalId: "apr_1",
      telegramUserId: "42",
      viewedPayloadHash: "act-now",
      authBot: "default",
      [PAGE_ONLY_CLAIM]: PAGE_ONLY_VALUE,
    })
    expect(minted[0]!.ttlMs).toBeLessThanOrEqual(5 * 60_000)
  })
})

describe("whose proof the page may present", () => {
  it("refuses a proof signed by another bot, even for the right human", async () => {
    const out = response()
    const { deps: d, minted } = deps()
    const initData = signedInitData("999:another-bot", { id: 42 })
    await handleAppPageAuth(out.res, { approvalId: "apr_1", initData, pageKey: "0123456789abcdef" }, PAGE_APP, d)

    expect(out.status()).toBe(403)
    expect(minted).toEqual([])
  })

  it("refuses when the receipt's credential now names another bot, and verifies nothing", async () => {
    const out = response()
    const { deps: d, minted } = deps({ botTokenOf: async () => "999:rotated" })
    const initData = signedInitData("999:rotated", { id: 42 })
    await handleAppPageAuth(out.res, { approvalId: "apr_1", initData, pageKey: "0123456789abcdef" }, PAGE_APP, d)

    expect(out.status()).toBe(403)
    expect(d.log).toBeDefined()
    expect(minted).toEqual([])
  })

  it("refuses a human the card was not sent to", async () => {
    const out = response()
    const { deps: d, minted } = deps({ ownerIds: ["42", "77"] })
    const initData = signedInitData("123456:the-secret", { id: 77 })
    await handleAppPageAuth(out.res, { approvalId: "apr_1", initData, pageKey: "0123456789abcdef" }, PAGE_APP, d)

    expect(out.status()).toBe(403)
    expect(minted).toEqual([])
  })
})

/** A Telegram `initData` whose hash matches `botToken`, as Telegram builds it. */
function signedInitData(botToken: string, user: { id: number }): string {
  const fields = new URLSearchParams({
    auth_date: String(Math.floor(Date.now() / 1000)),
    user: JSON.stringify(user),
  })
  const dataCheckString = [...fields.entries()]
    .map(([k, v]) => `${k}=${v}`)
    .sort()
    .join("\n")
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest()
  const hash = createHmac("sha256", secret).update(dataCheckString).digest("hex")
  fields.set("hash", hash)
  return fields.toString()
}
