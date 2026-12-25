/** What the Rules tab says of a change: the words, the form's refusals, and the rule that a result never says "nothing was written" unless the daemon did. */
import { describe, expect, it } from "vitest"

import { CUT_NOTE, EMPTY_FORM, FORM_LIMITS, GRANT_LIFE_NOTE, SEND_NOTE, cardForm, confirmCommand, draftSections, gestureOfForm, gestureText, leftOpenText, outcomeWords, refusedText, removalForm, requestLines } from "../approvals/ui/draft-model.js"
import { readDraft, readRequest } from "../approvals/ui/draft-read.js"
import { REQ_ID, draftOf, requestOf } from "./approvals-draft-fixtures.js"

const draft = (over: Record<string, unknown> = {}) => readDraft(draftOf(over))!
const request = (over: Record<string, unknown> = {}) => readRequest(requestOf(over))!

describe("the words of a draft", () => {
  it("says that sending writes nothing", () => {
    expect(SEND_NOTE).toMatch(/^Sending writes nothing\./)
  })
  it("shows the change, what changes, the gate before and after, what is not judged, and the block, in that order", () => {
    const titles = draftSections(draft()).map(s => s.title)
    expect(titles).toEqual(["The change", "What changes in the rules", "What the gate says, for operator:drafter calling app:crm/send_mail", "Not judged here", "The block that would be sealed"])
    const gate = draftSections(draft()).find(s => s.title.startsWith("What the gate"))!
    expect(gate.lines.join(" ")).toContain("Before: lets the call through")
    expect(gate.lines.join(" ")).toContain("After: refuses it")
  })
  it("says so when the change was not tried on the gate", () => {
    const { preview: _p, ...rest } = draftOf()
    const s = draftSections(readDraft(rest)!).find(x => x.title === "What the gate says")!
    expect(s.lines.join(" ")).toContain("was not tried on the gate")
  })
  it("says what a differing copy would lose", () => {
    const s = draftSections(draft({ copyDiff: { loosens: ["agent other: app:x/y: deny -> no rule"], tightens: [], other: [], wide: [] } })).find(x => x.title.startsWith("Lost"))!
    expect(s.lines.join(" ")).toContain("app:x/y")
  })
  it("says a cut block is cut, and that the whole change is read at the confirmation", () => {
    const d = draft({ block: { defaults: { rules: { big: "x".repeat(300_000) } } } })
    expect(draftSections(d).at(-1)!.title).toContain("(cut)")
    expect(CUT_NOTE).toContain("The whole change is read when you confirm it")
    expect(CUT_NOTE).toContain("Sending stays possible")
  })
  it("counts the entries of a list it did not show", () => {
    const many = Array.from({ length: 105 }, (_, i) => `l${i}`)
    const lines = draftSections(draft({ diff: { loosens: many, tightens: [], other: [], wide: [] } }))[1]!.lines
    expect(lines.at(-1)).toBe("and 5 more not shown")
  })
  it("reads a gesture as a sentence, for a set and for a removal", () => {
    expect(gestureText(draft().gesture)).toBe("Set app:crm/send_mail to deny for agent drafter")
    expect(gestureText(draft({ gesture: { kind: "remove", layer: { kind: "defaults" }, target: "app:crm/*" } }).gesture)).toBe("Remove the rule for app:crm/* from every agent (defaults)")
  })
})

describe("the words of a request", () => {
  it("gives the command, with the id, when only the terminal can answer", () => {
    const lines = requestLines(request({ phone: false }))
    expect(lines.join("\n")).toContain(`It can only be answered at the terminal, with: agentproto approvals confirm ${REQ_ID}`)
    expect(confirmCommand(REQ_ID)).toBe(`agentproto approvals confirm ${REQ_ID}`)
  })
  it("offers the phone and the command when the phone can answer, and says nothing is written yet", () => {
    const text = requestLines(request()).join("\n")
    expect(text).toContain("Answer it on your phone")
    expect(text).toContain("Nothing is written until you confirm")
    expect(text).toContain(GRANT_LIFE_NOTE)
  })
  it("says the daemon is writing the rules while an approval has no result yet, and only then", () => {
    expect(requestLines(request({ status: "approved" }), true)).toEqual(["Approved. The daemon is writing the rules…"])
    expect(requestLines(request({ status: "approved" }), false).join(" ")).toContain("did not say whether the rules were written")
    expect(requestLines(request({ status: "approved", outcome: { applied: true } }), true).join(" ")).toContain("Approved and written")
  })
  it("never promises a way to cancel that the page does not have: it says it can be answered or left to expire", () => {
    expect(GRANT_LIFE_NOTE).toBe("This read lasts 15 minutes. The request may outlive it: it can still be answered, or left to expire.")
    expect(leftOpenText(REQ_ID)).not.toMatch(/cancel/i)
  })
  it("follows the command's rule for the result: written, approved but not written, refused, ended, and not said", () => {
    expect(outcomeWords(request({ status: "approved", outcome: { applied: true } }))).toBe("Approved and written: the sealed rules are the new ones.")
    expect(outcomeWords(request({ status: "approved", outcome: { applied: true, reason: "copy_unwritten", message: "the copy was not updated" } }))).toContain("Warning, copy_unwritten: the copy was not updated")
    expect(outcomeWords(request({ status: "approved", outcome: { applied: false, reason: "seal_changed" } }))).toBe("Approved, but nothing was written: seal_changed.")
    expect(outcomeWords(request({ status: "approved" }))).toContain("did not say whether the rules were written")
    expect(outcomeWords(request({ status: "approved" }))).not.toContain("nothing was written")
    expect(outcomeWords(request({ status: "denied" }))).toBe("Refused: nothing was written.")
    expect(outcomeWords(request({ status: "expired" }))).toBe("The request ended as expired: nothing was written by this answer.")
  })
  it("says a refused call changed nothing, with the daemon's own words", () => {
    expect(refusedText("request_open", "this draft was already sent")).toBe("this draft was already sent (request_open) Nothing was changed by this call.")
  })
})

describe("the form", () => {
  const form = { ...EMPTY_FORM, target: "app:crm/send_mail", layerKind: "agent" as const, layerName: "drafter" }
  it("makes the gesture the daemon reads, and only what the verdict allows", () => {
    expect(gestureOfForm({ ...form, verdict: "deny", exception: "none", responders: "owner" })).toEqual({ ok: true, gesture: { kind: "set", layer: { kind: "agent", name: "drafter" }, target: "app:crm/send_mail", verdict: "deny", exception: "none" } })
    expect(gestureOfForm({ ...form, verdict: "ask", responders: "owner, delegate\nsupervisor", exception: "none" })).toEqual({ ok: true, gesture: { kind: "set", layer: { kind: "agent", name: "drafter" }, target: "app:crm/send_mail", verdict: "ask", responders: ["owner", "delegate", "supervisor"] } })
    expect(gestureOfForm({ ...form, verdict: "allow", responders: "owner", exception: "x" })).toMatchObject({ ok: true, gesture: { verdict: "allow" } })
    expect((gestureOfForm({ ...form, verdict: "allow", responders: "owner" }) as { gesture: Record<string, unknown> }).gesture).not.toHaveProperty("responders")
  })
  it("sends the agent and tool to try only when typed", () => {
    expect((gestureOfForm({ ...form, previewAgent: "drafter" }) as { gesture: Record<string, unknown> }).gesture.preview).toEqual({ agent: "drafter" })
    expect((gestureOfForm(form) as { gesture: Record<string, unknown> }).gesture).not.toHaveProperty("preview")
  })
  it("makes a removal with no verdict", () => {
    expect(gestureOfForm({ ...form, kind: "remove", verdict: "deny" })).toEqual({ ok: true, gesture: { kind: "remove", layer: { kind: "agent", name: "drafter" }, target: "app:crm/send_mail" } })
  })
  it("refuses, before sending, what the daemon would refuse", () => {
    const msg = (f: object) => { const r = gestureOfForm({ ...form, ...f }); return r.ok ? "ok" : r.message }
    expect(msg({ target: "  " })).toMatch(/Name the tool/)
    expect(msg({ target: "x".repeat(FORM_LIMITS.target + 1) })).toMatch(/at most 200/)
    expect(msg({ layerName: "" })).toMatch(/Name the agent/)
    expect(msg({ layerName: "n".repeat(121) })).toMatch(/at most 120/)
    expect(msg({ verdict: "ask", responders: Array.from({ length: 9 }, (_, i) => `r${i}`).join(",") })).toMatch(/At most 8 responders/)
    expect(msg({ verdict: "ask", responders: "r".repeat(201) })).toMatch(/at most 200/)
    expect(msg({ verdict: "deny", exception: Array.from({ length: 9 }, (_, i) => `r${i}`).join(",") })).toMatch(/At most 8/)
    expect(msg({ previewAgent: "a".repeat(121) })).toMatch(/at most 120/)
    expect(msg({ previewTarget: "t".repeat(201) })).toMatch(/at most 200/)
  })
  it("accepts the largest gesture the limits allow, even in wide characters, under the body ceiling", () => {
    const wide = "𝒳".repeat(100)
    const names = Array.from({ length: 8 }, () => wide).join(",")
    expect(gestureOfForm({ ...form, target: wide, layerName: wide.slice(0, 60), verdict: "ask", responders: names, previewAgent: wide.slice(0, 60), previewTarget: wide }).ok).toBe(true)
  })
  it("starts a removal from a rule's row and a rule from a card, and neither sends anything", () => {
    expect(removalForm({ layerKind: "agent", layer: "drafter", target: "app:crm/*" })).toMatchObject({ kind: "remove", layerKind: "agent", layerName: "drafter", target: "app:crm/*" })
    expect(removalForm({ layerKind: "defaults", layer: "defaults", target: "app:crm/*" })).toMatchObject({ layerKind: "defaults", layerName: "" })
    expect(removalForm({ layerKind: "mystery", layer: "x", target: "y" })).toBeUndefined()
    expect(cardForm("allow", "app:crm/send_mail")).toMatchObject({ kind: "set", verdict: "allow", target: "app:crm/send_mail", layerKind: "", previewTarget: "app:crm/send_mail" })
  })
})
