/**
 * The page route's brake: spent before the proof, and by identity only once the proof holds.
 *
 * The regression this pins: behind a tunnel nothing about the connection is trustworthy, so an allowance counted by address
 * would be either useless or a way to lock the owner out. Here a stranger can spend the route's and a request's allowance —
 * never an identity's, since an identity is only counted once the exchange proved it.
 */

import { beforeEach, describe, expect, it } from "vitest"

import { createPageAttempts, PAGE_ATTEMPT_LIMITS, type PageAttemptLimits } from "../approvals/page-attempts.js"

const LIMITS: PageAttemptLimits = { perRequest: 3, global: 10, perIdentity: 2, windowMs: 1_000, maxRequests: 4 }

let at: number
beforeEach(() => {
  at = 1_000_000
})
const clock = (): number => at

describe("the page's brake", () => {
  it("refuses a request that spends its own allowance", () => {
    const brake = createPageAttempts(LIMITS, clock)
    expect(brake.beforeProof("apr_1")).toBeUndefined()
    expect(brake.beforeProof("apr_1")).toBeUndefined()
    expect(brake.beforeProof("apr_1")).toBeUndefined()
    expect(brake.beforeProof("apr_1")).toBe("too_many_for_this_request")
  })

  it("refuses everyone once the route's allowance is spent", () => {
    const brake = createPageAttempts(LIMITS, clock)
    const ids = Array.from({ length: LIMITS.global + 1 }, (_, i) => `apr_${i}`)
    const answers = ids.map(id => brake.beforeProof(id))
    expect(answers.slice(0, LIMITS.global).every(answer => answer === undefined)).toBe(true)
    expect(answers[LIMITS.global]).toBe("too_many_here")
  })

  it("never spends an identity's allowance for an attempt that proved nothing", () => {
    const brake = createPageAttempts(LIMITS, clock)
    for (let i = 0; i < LIMITS.perRequest; i++) brake.beforeProof("apr_1")
    // The same identity's allowance is untouched: the exchange never proved anyone here.
    expect(brake.afterProof("42")).toBeUndefined()
    expect(brake.afterProof("42")).toBeUndefined()
    expect(brake.afterProof("42")).toBe("too_many_for_you")
  })

  it("lets a proof through after strangers spent their allowance elsewhere", () => {
    const brake = createPageAttempts(LIMITS, clock)
    // A stranger hammers one request until the route is nearly spent.
    for (let i = 0; i < LIMITS.global - 1; i++) brake.beforeProof(`stranger_${i % 3}`)
    // The owner's own exchange is still counted, and its identity's allowance is whole.
    expect(brake.beforeProof("apr_owner")).toBeUndefined()
    expect(brake.afterProof("42")).toBeUndefined()
  })

  it("frees the allowance again once the window has passed", () => {
    const brake = createPageAttempts(LIMITS, clock)
    for (let i = 0; i < LIMITS.perRequest; i++) brake.beforeProof("apr_1")
    expect(brake.beforeProof("apr_1")).toBe("too_many_for_this_request")
    at += LIMITS.windowMs
    expect(brake.beforeProof("apr_1")).toBeUndefined()
  })

  it("keeps a bounded table of the keys strangers hand it", () => {
    const brake = createPageAttempts({ ...LIMITS, global: 1_000, maxRequests: 4 }, clock)
    // Fifty keys pass through a table that remembers four: the newest is still counted where it matters, and the oldest is
    // forgotten rather than kept for ever on a stranger's say-so.
    for (let i = 0; i < 50; i++) brake.beforeProof(`key_${i}`)
    for (let i = 0; i < LIMITS.perRequest - 1; i++) brake.beforeProof("key_49")
    expect(brake.beforeProof("key_49")).toBe("too_many_for_this_request")
    expect(brake.beforeProof("key_0")).toBeUndefined()
  })

  it("ships default limits that are finite and small", () => {
    for (const value of [PAGE_ATTEMPT_LIMITS.perRequest, PAGE_ATTEMPT_LIMITS.global, PAGE_ATTEMPT_LIMITS.perIdentity, PAGE_ATTEMPT_LIMITS.windowMs, PAGE_ATTEMPT_LIMITS.maxRequests]) {
      expect(Number.isFinite(value) && value > 0).toBe(true)
    }
  })
})
