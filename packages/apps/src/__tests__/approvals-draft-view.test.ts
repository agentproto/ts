/** The draft and its request on a fake DOM: text only, the command in full, and a source that never reaches for markup. Every value is invented. */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

import { readDraft, readRequest } from "../approvals/ui/draft-read.js"
import { paintDraft, type Doc, type DraftView, type El } from "../approvals/ui/draft-view.js"
import { REQ_ID, draftOf, requestOf } from "./approvals-draft-fixtures.js"

class Fake implements El {
  children: Array<Fake | string> = []
  attrs: Record<string, string> = {}
  listeners: Array<() => void> = []
  className = ""
  disabled?: boolean
  constructor(readonly tag: string, public textContent: string | null = null) {}
  append(...n: Array<El | string>): void { this.children.push(...(n as Array<Fake | string>)) }
  replaceChildren(...n: Array<El | string>): void { this.children = [...(n as Array<Fake | string>)] }
  setAttribute(k: string, v: string): void { this.attrs[k] = v }
  addEventListener(_t: "click", l: () => void): void { this.listeners.push(l) }
  text(): string { return [this.textContent ?? "", ...this.children.map(c => (typeof c === "string" ? c : c.text()))].join("\n") }
  all(tag: string): Fake[] { return this.children.flatMap(c => (typeof c === "string" ? [] : [...(c.tag === tag ? [c] : []), ...c.all(tag)])) }
}
const doc: Doc = { createElement: tag => new Fake(tag) }
const paint = (v: DraftView): { host: Fake; sent: string[] } => {
  const host = new Fake("div"), sent: string[] = []
  paintDraft(doc, host, v, { send: () => void sent.push("send"), cancel: () => void sent.push("cancel") })
  return { host, sent }
}
const draft = (over: Record<string, unknown> = {}) => readDraft(draftOf(over))!
const request = (over: Record<string, unknown> = {}) => readRequest(requestOf(over))!

describe("a draft on screen", () => {
  it("says sending writes nothing, shows before and after, and what is not judged", () => {
    const t = paint({ phase: "ready", draft: draft() }).host.text()
    expect(t).toContain("Sending writes nothing.")
    expect(t).toContain("Before: lets the call through")
    expect(t).toContain("After: refuses it (rule_deny)")
    expect(t).toContain("Not judged here")
    expect(t).toContain("the input of a call and its command are not judged here")
  })
  it("sends only when the button is pressed, and the button does nothing else", () => {
    const { host, sent } = paint({ phase: "ready", draft: draft() })
    const b = host.all("button").find(x => x.textContent === "Send for confirmation")!
    expect(sent).toEqual([])
    b.listeners.forEach(l => l())
    expect(sent).toEqual(["send"])
  })
  it("keeps the send button on a cut draft, with the note that the whole change is read at the confirmation", () => {
    const { host } = paint({ phase: "ready", draft: draft({ block: { defaults: { rules: { big: "x".repeat(300_000) } } } }) })
    expect(host.text()).toContain("The whole change is read when you confirm it")
    expect(host.all("button").find(x => x.textContent === "Send for confirmation")!.disabled).toBe(false)
  })
  it("disables the button while sending and while a request waits, and says why", () => {
    expect(paint({ phase: "sending", draft: draft() }).host.all("button")[0]!.disabled).toBe(true)
    const waiting = paint({ phase: "sent", draft: draft(), request: request() })
    expect(waiting.host.all("button").find(x => x.textContent === "Send for confirmation")!.disabled).toBe(true)
    expect(waiting.host.text()).toContain("still waiting")
  })
  it("disables both buttons while a call is on its way", () => {
    for (const phase of ["preparing", "sending", "cancelling"] as const) {
      const buttons = paint({ phase, draft: draft(), request: request() }).host.all("button")
      expect(buttons, phase).toHaveLength(2)
      expect(buttons.every(b => b.disabled === true), phase).toBe(true)
    }
  })
  it("shows text as text: markup in a received text is a string in a text node, never an element", () => {
    const evil = `<img src=x onerror=alert(1)>`
    const d = draft({ diff: { loosens: [evil], tightens: [], other: [], wide: [] }, gesture: { kind: "set", layer: { kind: "agent", name: evil }, target: evil, verdict: "deny" } })
    const { host } = paint({ phase: "ready", draft: d })
    expect(host.text()).toContain(evil)
    expect(host.all("img")).toHaveLength(0)
    const tags = new Set<string>()
    const walk = (n: Fake): void => { tags.add(n.tag); n.children.forEach(c => typeof c !== "string" && walk(c)) }
    walk(host)
    expect([...tags].every(t => ["div", "h2", "h3", "p", "ul", "li", "pre", "article", "button"].includes(t))).toBe(true)
  })
})

describe("a request on screen", () => {
  it("gives the full command with the id when only the terminal can answer, and a way to cancel while it waits", () => {
    const { host, sent } = paint({ phase: "sent", request: request({ phone: false }) })
    expect(host.text()).toContain(`It can only be answered at the terminal, with: agentproto approvals confirm ${REQ_ID}`)
    host.all("button").find(x => x.textContent === "Cancel this request")!.listeners.forEach(l => l())
    expect(sent).toEqual(["cancel"])
  })
  it("says the result in the command's words, and offers no cancel once it has an answer", () => {
    const { host } = paint({ phase: "ended", request: request({ status: "approved", outcome: { applied: false, reason: "seal_changed" } }) })
    expect(host.text()).toContain("Approved, but nothing was written: seal_changed.")
    expect(host.all("button")).toHaveLength(0)
    expect(paint({ phase: "ended", request: request({ status: "approved" }) }).host.text()).not.toContain("nothing was written")
  })
})

describe("what else is said", () => {
  it("says a refused call changed nothing, and the form's refusal before anything was sent", () => {
    expect(paint({ phase: "ready", problem: { problem: "refused", code: "no_change", message: "this changes nothing" } }).host.text()).toContain("Nothing was changed by this call.")
    expect(paint({ phase: "idle", formMessage: "Name the tool, or a pattern of tools." }).host.text()).toContain("Name the tool")
  })
  it("says a request left waiting may still be answered when the grant ended, and shows no draft", () => {
    const t = paint({ phase: "ended", problem: { problem: "ended" }, leftOpen: REQ_ID }).host.text()
    expect(t).toContain(`agentproto approvals confirm ${REQ_ID}`)
    expect(t).toContain("left to expire")
  })
  it("never leaves the area silently empty", () => {
    expect(paint({ phase: "idle" }).host.text()).toContain("shows no draft yet")
  })
})

describe("the source of the draft files", () => {
  const dir = join(fileURLToPath(new URL("../approvals/ui/", import.meta.url)))
  it("never writes received text as markup", () => {
    for (const f of ["draft-view.ts", "draft-controller.ts", "draft-model.ts", "draft-read.ts"]) {
      const src = readFileSync(join(dir, f), "utf8")
      expect(src, f).not.toMatch(/innerHTML|insertAdjacentHTML|outerHTML|document\.write|dangerouslySet/)
    }
  })
  it("has a form with no field that sends: the form only prepares", () => {
    const html = readFileSync(join(dir, "index.html"), "utf8")
    expect(html).toContain('id="draft-btn" type="submit">Prepare a draft')
  })
})
