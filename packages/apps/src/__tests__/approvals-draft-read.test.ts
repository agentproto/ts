/** What the Rules tab reads of a draft and its request: field by field, never half of an answer, and a cut that says so. Every value is invented. */
import { describe, expect, it } from "vitest"

import { SHOW, readDraft, readDraftAnswer, readRequest, readRequestAnswer, readState } from "../approvals/ui/draft-read.js"
import { REQ_ID, draftOf, requestOf, stateBody } from "./approvals-draft-fixtures.js"

describe("a draft", () => {
  it("is read with what the page shows, and nothing it does not show", () => {
    const d = readDraft(draftOf())!
    expect(d).toMatchObject({ id: "drf_1", expiresAt: 601_000, gesture: { kind: "set", verdict: "deny", layer: { kind: "agent", name: "drafter" } }, cut: false })
    expect(d.preview).toMatchObject({ agent: "operator:drafter", before: "lets the call through", after: "refuses it (rule_deny)", unchanged: false })
    expect(JSON.stringify(d)).not.toContain("owner")
    expect(JSON.stringify(d)).not.toContain("hhhh")
    expect(d.block).toContain('"rules"')
  })
  it("has no preview when the daemon sent none, and says nothing else of it", () => {
    const { preview: _p, ...rest } = draftOf()
    expect(readDraft(rest)?.preview).toBeUndefined()
  })
  it("is unreadable, whole, when a field it shows is missing or of another type", () => {
    for (const bad of [{ id: 1 }, { gesture: { kind: "set" } }, { gesture: { kind: "set", layer: { kind: "agent" }, target: "x", verdict: "deny" } }, { gesture: { kind: "set", layer: { kind: "defaults" }, target: "x", verdict: "maybe" } },
      { diff: { loosens: "x" } }, { diff: undefined }, { notJudged: "x" }, { expiresAt: "soon" }, { preview: { agent: "a" } }, { copyDiff: { loosens: 1 } }, { block: undefined }]) {
      expect(readDraft(draftOf(bad)), JSON.stringify(bad)).toBeUndefined()
    }
    expect(readDraft("x")).toBeUndefined()
    expect(readDraft(null)).toBeUndefined()
  })
  it("cuts a list over the ceiling with its count, and a block over it with a flag", () => {
    const many = Array.from({ length: SHOW.listEntries + 7 }, (_, i) => `line ${i}`)
    const d = readDraft(draftOf({ diff: { loosens: many, tightens: [], other: [], wide: [] } }))!
    expect(d.diff.loosens).toHaveLength(SHOW.listEntries)
    expect(d.diff.more).toBe(7)
    expect(d.cut).toBe(true)
    const big = readDraft(draftOf({ block: { defaults: { rules: { big: "x".repeat(SHOW.blockChars + 10) } } } }))!
    expect(big.block).toHaveLength(SHOW.blockChars)
    expect(big.cut).toBe(true)
  })
  it("cleans every text: hidden characters and line breaks are gone, and a long entry ends with an ellipsis", () => {
    const d = readDraft(draftOf({ diff: { loosens: [`a\u202eb\nc ${"z".repeat(900)}`], tightens: [], other: [], wide: [] } }))!
    expect(d.diff.loosens[0]).not.toMatch(/[\u202e\n]/)
    expect(d.diff.loosens[0]!.endsWith("…")).toBe(true)
    // The ellipsis comes after the entry's own characters.
    expect(d.diff.loosens[0]!.length).toBeLessThanOrEqual(SHOW.entry + 1)
  })
  it("reads only an ok answer", () => {
    expect(readDraftAnswer({ ok: true, draft: draftOf() })?.id).toBe("drf_1")
    expect(readDraftAnswer({ draft: draftOf() })).toBeUndefined()
    expect(readDraftAnswer({ ok: true })).toBeUndefined()
  })
})

describe("a request", () => {
  it("is read with its id, its status, whether the phone can answer, and what came of it", () => {
    expect(readRequest(requestOf())).toMatchObject({ id: REQ_ID, status: "pending", phone: true })
    expect(readRequest(requestOf({ status: "approved", outcome: { applied: false, reason: "seal_changed", message: "the rules moved" }, decided: { decision: "approve", channel: "operator_terminal", decidedAt: "2026-12-24T10:00:00.000Z" } })))
      .toMatchObject({ outcome: { applied: false, reason: "seal_changed" }, decided: { channel: "operator_terminal" } })
  })
  it("is unreadable when the id is not an approval id (it goes into a command), or a field has the wrong type", () => {
    for (const bad of [{ id: "apr_a b" }, { id: "x; rm -rf" }, { id: `apr_${"a".repeat(65)}` }, { id: 3 }, { status: 3 }, { phone: "yes" }, { phone: undefined }, { outcome: { applied: "yes" } }, { decided: { decision: 1 } }]) {
      expect(readRequest(requestOf(bad)), JSON.stringify(bad)).toBeUndefined()
    }
  })
  it("reads only an ok answer", () => {
    expect(readRequestAnswer({ ok: true, request: requestOf() })?.id).toBe(REQ_ID)
    expect(readRequestAnswer({ ok: false, request: requestOf() })).toBeUndefined()
  })
})

describe("the state", () => {
  it("is empty, a draft, a request, or both", () => {
    expect(readState(stateBody())).toEqual({})
    expect(readState(stateBody(draftOf()))?.draft?.id).toBe("drf_1")
    expect(readState(stateBody(draftOf(), requestOf()))?.request?.id).toBe(REQ_ID)
  })
  it("is unread whole when one part cannot be read: never half of it", () => {
    expect(readState(stateBody(draftOf({ id: 1 }), requestOf()))).toBeUndefined()
    expect(readState(stateBody(draftOf(), requestOf({ id: "nope" })))).toBeUndefined()
    expect(readState({ draft: draftOf() })).toBeUndefined()
  })
})
