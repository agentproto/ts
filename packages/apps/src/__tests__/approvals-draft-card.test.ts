/** The buttons of a waiting request's card: for one agent only when the daemon attested which, none on a change to the rules. Every value is invented. */
import { describe, expect, it } from "vitest"

import { CHOOSE_LAYER, EMPTY_FORM, EVERYONE_NOTE, cardForm, draftSections, gestureOfForm } from "../approvals/ui/draft-model.js"
import { readDraft } from "../approvals/ui/draft-read.js"
import { cardTarget, renderEntry } from "../approvals/ui/render.js"
import { draftOf } from "./approvals-draft-fixtures.js"

const entry = (approval: Record<string, unknown> = {}, over: Record<string, unknown> = {}): never => ({
  source: "approval", id: "apr_1", state: "pending",
  approval: { id: "apr_1", title: "Send mail", categoryVerified: true, state: "pending", target: "app:crm/send_mail", ...approval },
  ...over,
}) as never

describe("the buttons of a card", () => {
  it("name the agent the daemon attested for the session that asked, and nothing else", () => {
    const html = renderEntry(entry({ requester: { kind: "session", sessionId: "sess_1", agentId: "drafter" } }), "pending")
    expect(html).toContain('data-agent="drafter"')
    expect(html).toContain('data-target="app:crm/send_mail"')
  })
  it("name no agent when the request carries none, or came from the operator", () => {
    expect(renderEntry(entry({ requester: { kind: "session", sessionId: "sess_1" } }), "pending")).not.toContain("data-agent")
    expect(renderEntry(entry({ requester: { kind: "operator" } }), "pending")).not.toContain("data-agent")
    expect(renderEntry(entry(), "pending")).toContain("prepare-rule")
  })
  it("escape what they carry", () => {
    const html = renderEntry(entry({ requester: { kind: "session", sessionId: "s", agentId: `a"><img>` } }), "pending")
    expect(html).not.toContain("<img>")
  })
  it("are not on the card of a change to the rules, a withheld request, or one with no target or no wait", () => {
    expect(cardTarget(entry({ kind: "rules_change" }))).toBeUndefined()
    expect(renderEntry(entry({ kind: "rules_change" }), "pending")).not.toContain("prepare-rule")
    expect(renderEntry(entry({ withheld: "app_isolated" }), "pending")).not.toContain("prepare-rule")
    expect(renderEntry(entry({ target: undefined }), "pending")).not.toContain("prepare-rule")
    expect(renderEntry(entry({}, { state: "approved" }), "history")).not.toContain("prepare-rule")
  })
})

describe("the form a card starts", () => {
  it("is for the agent that asked when one is attested, tried on that agent and tool", () => {
    expect(cardForm("allow", "app:crm/send_mail", "drafter")).toMatchObject({ layerKind: "agent", layerName: "drafter", previewAgent: "drafter" })
  })
  it("leaves who it is for to be chosen when no agent is attested, and is refused until it is", () => {
    const f = cardForm("allow", "app:crm/send_mail")
    expect(f.layerKind).toBe("")
    expect(gestureOfForm(f)).toEqual({ ok: false, message: CHOOSE_LAYER })
    expect(gestureOfForm({ ...f, layerKind: "defaults" }).ok).toBe(true)
  })
  it("a form opened by hand starts with nobody chosen too", () => {
    expect(EMPTY_FORM.layerKind).toBe("")
    expect(gestureOfForm({ ...EMPTY_FORM, target: "app:x/y" })).toEqual({ ok: false, message: CHOOSE_LAYER })
  })
})

describe("a draft for every agent", () => {
  it("says so first, before the change", () => {
    const d = readDraft(draftOf({ gesture: { kind: "set", layer: { kind: "defaults" }, target: "app:crm/*", verdict: "allow" } }))!
    const s = draftSections(d)
    expect(s[0]).toEqual({ title: "Who it reaches", lines: [EVERYONE_NOTE] })
    expect(s[1]!.title).toBe("The change")
  })
  it("says nothing of the kind for one agent", () => {
    expect(draftSections(readDraft(draftOf())!)[0]!.title).toBe("The change")
  })
})
