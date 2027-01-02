/**
 * The page route's brake, and the one thing it must never do: let a stranger close the door of the person a card reached.
 *
 * Behind a tunnel nothing about the connection is trustworthy, so nothing is counted by address; and a proof only says an
 * identity is real, not that it is the human this card went to. So the allowances an accepted identity needs are spent by that
 * identity alone, and everything that gets nowhere is charged to an allowance of its own.
 */

import { beforeEach, describe, expect, it } from "vitest"

import { createPageAttempts, PAGE_ATTEMPT_LIMITS, type PageAttemptLimits } from "../approvals/page-attempts.js"

const LIMITS: PageAttemptLimits = {
  perRequest: 3,
  perIdentity: 2,
  unprovenPerRequest: 4,
  unprovenWhole: 8,
  windowMs: 1_000,
  maxRequests: 4,
}

let at: number
beforeEach(() => {
  at = 1_000_000
})
const clock = (): number => at

describe("the page's brake", () => {
  it("refuses the accepted identity that spends this request's allowance", () => {
    const brake = createPageAttempts({ ...LIMITS, perIdentity: 50 }, clock)
    for (let i = 0; i < LIMITS.perRequest; i++) expect(brake.afterProof("42", "apr_1")).toBeUndefined()
    expect(brake.afterProof("42", "apr_1")).toBe("too_many_for_this_request")
  })

  it("refuses the accepted identity that spends its own allowance, on any request", () => {
    const brake = createPageAttempts({ ...LIMITS, perRequest: 50 }, clock)
    for (let i = 0; i < LIMITS.perIdentity; i++) expect(brake.afterProof("42", `apr_${i}`)).toBeUndefined()
    expect(brake.afterProof("42", "apr_9")).toBe("too_many_for_you")
  })

  it("never spends the request's or the identity's allowance on an attempt that got nowhere", () => {
    const brake = createPageAttempts({ ...LIMITS, perRequest: 1, perIdentity: 1 }, clock)
    for (let i = 0; i < 50; i++) brake.afterFailedProof("apr_1")
    // Both allowances are still whole for the human this card reached.
    expect(brake.afterProof("42", "apr_1")).toBeUndefined()
  })

  it("caps repeated failures on an allowance of their own, by request and for the route", () => {
    const byRequest = createPageAttempts({ ...LIMITS, unprovenWhole: 1_000 }, clock)
    let perRequest: string | undefined
    for (let i = 0; i < 20 && perRequest === undefined; i++) perRequest = byRequest.afterFailedProof("apr_1")
    expect(perRequest).toBe("too_many_unproven")

    const routeWide = createPageAttempts(LIMITS, clock)
    let forTheRoute: string | undefined
    for (let i = 0; i < 50 && forTheRoute === undefined; i++) forTheRoute = routeWide.afterFailedProof(`apr_${i}`)
    expect(forTheRoute).toBe("too_many_unproven")
  })

  it("frees both allowances again once the window has passed", () => {
    const brake = createPageAttempts(LIMITS, clock)
    for (let i = 0; i < LIMITS.perRequest; i++) brake.afterProof("42", "apr_1")
    expect(brake.afterProof("42", "apr_1")).toBe("too_many_for_this_request")
    at += LIMITS.windowMs + 1
    expect(brake.afterProof("42", "apr_1")).toBeUndefined()
  })

  it("keeps a bounded table of the keys strangers hand it", () => {
    const brake = createPageAttempts({ ...LIMITS, unprovenWhole: 1_000, maxRequests: 4 }, clock)
    // A stranger naming a new request every time fills the table, and the oldest key makes room rather than the table growing.
    for (let i = 0; i < 50; i++) expect(brake.afterFailedProof(`apr_${i}`)).toBeUndefined()
    expect(brake.afterProof("42", "apr_1")).toBeUndefined()
  })

  it("ships allowances sized for a route facing the open network", () => {
    expect(PAGE_ATTEMPT_LIMITS.perRequest).toBeGreaterThan(1)
    expect(PAGE_ATTEMPT_LIMITS.perIdentity).toBeGreaterThan(PAGE_ATTEMPT_LIMITS.perRequest)
    expect(PAGE_ATTEMPT_LIMITS.unprovenWhole).toBeGreaterThan(PAGE_ATTEMPT_LIMITS.unprovenPerRequest)
  })
})
