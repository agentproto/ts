/** Which approved records a repeat of a call may find: the yes of an ordinary harness request answers its own prompt only. */
import { describe, expect, it } from "vitest"
import { findApprovalForCall, findReusable, isHarnessYes } from "../approvals/request-intake/lookup.js"
import { demandeurOfRecord } from "../approvals/request-intake/demandeur.js"
import type { ApprovalRecord } from "../approvals/types.js"

const base = (over: Partial<ApprovalRecord>): ApprovalRecord => ({
  id: "apr_1", kind: "tool:harness:claude/Write", target: "harness:claude/Write", title: "t", status: "approved", requestedAt: "2026-01-01T00:00:00.000Z",
  requestedBy: { sessionId: "sess_a" }, payloadHash: "h", preview: {}, ...over,
}) as ApprovalRecord

const find = (r: ApprovalRecord) => {
  const q = { demandeur: demandeurOfRecord(r), target: r.target, payloadHash: "h", subjects: [] as string[] }
  return { call: findApprovalForCall([r], q) !== undefined, reuse: findReusable([r], { ...q, class: r.reason === "exception" ? "exception" : r.voluntary ? "voluntary" : "ordinary" }) !== undefined }
}

describe("what a repeat of a call may find", () => {
  it.each([
    ["an approved ordinary harness request", { control: "harness", status: "approved" }, false, false],
    ["the same, not applied", { control: "harness", status: "approved", applied: "not_applied" }, false, false],
    ["the same, transmitted but never consumed (a stop between the two writes)", { control: "harness", status: "approved", applied: "transmitted" }, false, false],
    ["a pending ordinary harness request (a waiting prompt depends on it)", { control: "harness", status: "pending" }, false, true],
    ["an exception on a harness target", { control: "harness", status: "approved", reason: "exception" }, true, true],
    ["a voluntary request (control none)", { control: "none", status: "approved", voluntary: true }, true, true],
    ["an ordinary request of another control", { control: "host", status: "approved" }, true, true],
  ] as const)("%s: found by the door=%s, by reuse=%s", (_name, over, call, reuse) => {
    const found = find(base(over as Partial<ApprovalRecord>))
    expect(found.call).toBe(call)
    expect(found.reuse).toBe(reuse)
  })

  it("isHarnessYes reads the same table", () => {
    expect(isHarnessYes({ control: "harness", status: "approved" })).toBe(true)
    expect(isHarnessYes({ control: "harness", status: "pending" })).toBe(false)
    expect(isHarnessYes({ control: "harness", status: "approved", reason: "exception" })).toBe(false)
    expect(isHarnessYes({ control: "none", status: "approved", voluntary: true })).toBe(false)
  })
})
