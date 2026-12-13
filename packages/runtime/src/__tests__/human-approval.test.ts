/**
 * The shared human-approval wait loop (`requestHumanApproval`): the mechanics
 * both call sites delegate to. Approved, denied, expired, cancelled by the
 * signal; the site words its own refusal and consumes on its own terms.
 */

import { describe, expect, it, vi } from "vitest"
import { requestHumanApproval, type HumanApprovalEngine } from "../approvals/human-approval.js"
import type { ApprovalStatus } from "../approvals/types.js"

function engine(finalStatus: ApprovalStatus): HumanApprovalEngine {
  const request = vi.fn((): { id: string; status: ApprovalStatus } => ({ id: "a", status: "pending" }))
  const wait = vi.fn(async (): Promise<{ id: string; status: ApprovalStatus } | undefined> => ({ id: "a", status: finalStatus }))
  const consume = vi.fn()
  return { request, wait, consume }
}

const INPUT = { kind: "kind", title: "title", preview: {}, payload: {}, expiresAt: new Date(Date.now() + 60_000).toISOString() }

describe("requestHumanApproval", () => {
  it("an approved decision is decided and hands the record id back", async () => {
    const e = engine("approved")
    const outcome = await requestHumanApproval(e, INPUT, { operator: true }, { deadline: Date.now() + 60_000 })
    expect(outcome).toEqual({ outcome: "decided", status: "approved", id: "a" })
    expect(e.consume).not.toHaveBeenCalled()
  })
  it("a denied decision is decided with its status; the site words the refusal", async () => {
    const e = engine("denied")
    const outcome = await requestHumanApproval(e, INPUT, { operator: true }, { deadline: Date.now() + 60_000 })
    expect(outcome).toEqual({ outcome: "decided", status: "denied", id: "a" })
    expect(e.consume).not.toHaveBeenCalled()
  })
  it("an expired decision is decided with its status", async () => {
    const e = engine("expired")
    const outcome = await requestHumanApproval(e, INPUT, { operator: true }, { deadline: Date.now() + 60_000 })
    expect(outcome).toEqual({ outcome: "decided", status: "expired", id: "a" })
  })
  it("a deadline that passes while pending answers expired", async () => {
    const e = engine("pending")
    e.wait = vi.fn(async (): Promise<{ id: string; status: ApprovalStatus } | undefined> => ({ id: "a", status: "pending" }))
    const outcome = await requestHumanApproval(e, INPUT, { operator: true }, { deadline: Date.now() - 1 })
    expect(outcome).toEqual({ outcome: "expired" })
  })
  it("a caller signal aborting the wait answers cancelled", async () => {
    const e = engine("pending")
    e.wait = vi.fn((): Promise<{ id: string; status: ApprovalStatus } | undefined> => new Promise(() => {}))
    const controller = new AbortController()
    const result = requestHumanApproval(e, INPUT, { operator: true }, { deadline: Date.now() + 60_000, signal: controller.signal })
    controller.abort()
    expect(await result).toEqual({ outcome: "cancelled" })
  })
  it("a record vanishing mid-wait answers disappeared", async () => {
    const e = engine("pending")
    e.wait = vi.fn(async (): Promise<{ id: string; status: ApprovalStatus } | undefined> => undefined)
    const outcome = await requestHumanApproval(e, INPUT, { operator: true }, { deadline: Date.now() + 60_000 })
    expect(outcome).toEqual({ outcome: "disappeared" })
  })
})
