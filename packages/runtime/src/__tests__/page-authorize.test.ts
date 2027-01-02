/**
 * The order of the page's single exchange, and what a refusal is allowed to contain.
 *
 * The two things these cases exist to protect: a stranger's attempts are spent before any proof is looked at (so an exhausted
 * route never costs the owner their native buttons, which never come through here), and a refusal never carries the act — a page
 * that cannot prove who opened it learns nothing, not even whether the request exists.
 */

import { describe, expect, it } from "vitest"

import { authorizePageExchange, PAGE_REFUSAL, PAGE_TOO_MANY, type PageAuthInput, type PageReceipt } from "../approvals/page-authorize.js"
import { createPageAttempts, type PageAttemptLimits } from "../approvals/page-attempts.js"

const LIMITS: PageAttemptLimits = {
  perRequest: 3,
  perIdentity: 2,
  unprovenPerRequest: 100,
  unprovenWhole: 1_000,
  windowMs: 60_000,
  maxRequests: 50,
}

const RECEIPT: PageReceipt = { botId: "123456", chatId: "42", alias: "default" }
const OWNER = ["42"]

const PENDING = { id: "apr_1", status: "pending", payloadHash: "act-now" }

function input(overrides: Partial<PageAuthInput> = {}) {
  const asked: string[] = []
  const base: PageAuthInput = {
    attempts: createPageAttempts(LIMITS, () => 0),
    askedApprovalId: "apr_1",
    approval: PENDING,
    receipt: RECEIPT,
    resolvedBotId: "123456",
    verify: async () => {
      asked.push("verify")
      return { ok: true as const, identityId: "42" }
    },
    ownerIds: OWNER,
    ...overrides,
  }
  return { base, verifications: asked }
}

describe("the page's exchange", () => {
  it("opens the page on the act the daemon holds, with no hash from the page", async () => {
    const { base } = input()
    const result = await authorizePageExchange(base)

    expect(result).toEqual({
      ok: true,
      claims: { approvalId: "apr_1", identityId: "42", viewedPayloadHash: "act-now" },
      act: { approvalId: "apr_1", payloadHash: "act-now" },
    })
  })

  it("accepts a later exchange that names the act still in force", async () => {
    const { base } = input({ viewedPayloadHash: "act-now" })
    expect(await authorizePageExchange(base)).toMatchObject({ ok: true })
  })

  it("refuses an exchange that names an act that has moved, and carries no act", async () => {
    const { base } = input({ viewedPayloadHash: "act-before" })
    const result = await authorizePageExchange(base)

    expect(result).toEqual({ ok: false, reason: "act_changed", status: PAGE_REFUSAL.status })
    expect(JSON.stringify(result)).not.toContain("act-now")
  })

  it("answers a request it does not hold exactly like one it holds and has finished", async () => {
    const unknown = await authorizePageExchange(input({ approval: undefined }).base)
    const finished = await authorizePageExchange(input({ approval: { ...PENDING, status: "approved" } }).base)

    expect(unknown).toEqual({ ok: false, reason: "request_unknown", status: PAGE_REFUSAL.status })
    expect(finished).toEqual({ ok: false, reason: "not_pending", status: PAGE_REFUSAL.status })
  })

  it("refuses the wrong human exactly like a request that does not exist, with no act", async () => {
    const stranger = await authorizePageExchange(input({ verify: async () => ({ ok: true, identityId: "99" }) }).base)
    const unknown = await authorizePageExchange(input({ approval: undefined }).base)

    // One answer outside, whatever the reason inside: the status and the shape are the same, so the reader cannot tell the two
    // cases apart — and neither result carries the act.
    expect(stranger).toMatchObject({ ok: false, reason: "identity_refused", status: PAGE_REFUSAL.status })
    expect(unknown).toMatchObject({ ok: false, reason: "request_unknown", status: PAGE_REFUSAL.status })
    expect(JSON.stringify(stranger)).not.toContain("act-now")
  })

  it("refuses an opener no longer among the owner's humans", async () => {
    const result = await authorizePageExchange(input({ ownerIds: [] }).base)
    expect(result).toEqual({ ok: false, reason: "identity_refused", status: PAGE_REFUSAL.status })
  })

  it("counts a stranger's attempts without ever refusing the owner", async () => {
    const attempts = createPageAttempts({ ...LIMITS, perRequest: 1, perIdentity: 1 }, () => 0)
    const { base, verifications } = input({ attempts })
    // A stranger who proves nothing, over and over: the door stays open for the person the card was sent to.
    for (let i = 0; i < 5; i++) await authorizePageExchange(input({ attempts, verify: async () => ({ ok: false }) }).base)
    expect(await authorizePageExchange(base)).toMatchObject({ ok: true })
    expect(verifications).toHaveLength(1)
  })

  it("caps repeated failures on an allowance of their own", async () => {
    const attempts = createPageAttempts({ ...LIMITS, unprovenPerRequest: 2 }, () => 0)
    let last: unknown
    for (let i = 0; i < 40 && !(last as { reason?: string })?.reason?.startsWith("too_many"); i++) {
      last = await authorizePageExchange(input({ attempts, verify: async () => ({ ok: false }) }).base)
    }
    expect(last).toMatchObject({ ok: false, status: PAGE_TOO_MANY.status })
    // Still nothing taken from the owner.
    expect(await authorizePageExchange(input({ attempts }).base)).toMatchObject({ ok: true })
  })

  it("spends nothing of the request's allowance on a real identity the card was not sent to", async () => {
    const attempts = createPageAttempts({ ...LIMITS, perRequest: 1, perIdentity: 1 }, () => 0)
    // Any Telegram user who speaks to the bot can prove an identity: none of them may close the page of the human it reached.
    for (let i = 0; i < 10; i++) {
      const stranger = await authorizePageExchange(input({ attempts, verify: async () => ({ ok: true, telegramUserId: "99" }) }).base)
      expect(stranger).toMatchObject({ ok: false, reason: "identity_refused" })
    }
    expect(await authorizePageExchange(input({ attempts }).base)).toMatchObject({ ok: true })
  })

  it("spends nothing on an identity it has not proven", async () => {
    const attempts = createPageAttempts({ ...LIMITS, perIdentity: 1 }, () => 0)
    const liar = await authorizePageExchange(input({ attempts, verify: async () => ({ ok: false }) }).base)
    // The unproven attempts cost the route and the request, never the identity: the owner's own exchange still goes through.
    const owner = await authorizePageExchange(input({ attempts }).base)

    expect(liar).toEqual({ ok: false, reason: "identity_unproven", status: PAGE_REFUSAL.status })
    expect(owner).toMatchObject({ ok: true })
  })

  it("stops an identity that spends its own allowance", async () => {
    const attempts = createPageAttempts({ ...LIMITS, perRequest: 50, perIdentity: 1 }, () => 0)
    expect(await authorizePageExchange(input({ attempts }).base)).toMatchObject({ ok: true })
    expect(await authorizePageExchange(input({ attempts }).base)).toEqual({
      ok: false,
      reason: "too_many_for_you",
      status: PAGE_TOO_MANY.status,
    })
  })

  it("refuses without a receipt, and verifies nothing", async () => {
    const { base, verifications } = input({ receipt: undefined })
    expect(await authorizePageExchange(base)).toEqual({ ok: false, reason: "receipt_changed", status: PAGE_REFUSAL.status })
    expect(verifications).toEqual([])
  })

  it("refuses when the receipt's credential now names another bot, and verifies nothing", async () => {
    const { base, verifications } = input({ resolvedBotId: "999" })
    expect(await authorizePageExchange(base)).toEqual({ ok: false, reason: "another_bot_now", status: PAGE_REFUSAL.status })
    expect(verifications).toEqual([])
  })

  it("refuses when the credential resolves nothing at all", async () => {
    const { base, verifications } = input({ resolvedBotId: undefined })
    expect(await authorizePageExchange(base)).toEqual({ ok: false, reason: "another_bot_now", status: PAGE_REFUSAL.status })
    expect(verifications).toEqual([])
  })
})

describe("which human a card reached", () => {
  it("refuses a card posted in a group: a group is not a person", async () => {
    const result = await authorizePageExchange(
      input({ receipt: { botId: "123456", chatId: "-100200", alias: "default" } }).base,
    )
    // A receipt that can name nobody is a receipt problem, said as such, and it is judged before any human is compared.
    expect(result).toEqual({ ok: false, reason: "receipt_changed", status: PAGE_REFUSAL.status })
  })

  it("judges that before the proof, so no token of the wrong bot is even looked at", async () => {
    const { base, verifications } = input({ receipt: { botId: "123456", chatId: "", alias: "default" } })
    expect(await authorizePageExchange(base)).toEqual({ ok: false, reason: "receipt_changed", status: PAGE_REFUSAL.status })
    expect(verifications).toEqual([])
  })
})
