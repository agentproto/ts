/**
 * Paints the draft and its request. DOM calls only, `createElement` and `textContent`: nothing received from the daemon is ever read as markup, so
 * no markup is ever parsed here (a test reads this source and fails on any call that would). The DOM is handed in as `Doc`, so the whole view has a test on a fake one.
 */
import type { Problem } from "./rules-client.js"
import { problemTextFor } from "./rules-render.js"
import type { DraftPage, RequestPage } from "./draft-read.js"
import { CUT_NOTE, DRAFT_LIFE_NOTE, FORGOTTEN_NOTE, NOT_YET, SEND_NOTE, draftSections, leftOpenText, refusedText, requestLines } from "./draft-model.js"

export interface El {
  textContent: string | null
  className: string
  disabled?: boolean
  append(...nodes: Array<El | string>): void
  replaceChildren(...nodes: Array<El | string>): void
  setAttribute(name: string, value: string): void
  addEventListener(type: "click", listener: () => void): void
}
export interface Doc { createElement(tag: string): El }

export type Phase = "idle" | "preparing" | "ready" | "sending" | "sent" | "cancelling" | "ended"

/** What the controller hands the view. Every text in it came from the daemon or from the page's own words, and is shown as text. */
export interface DraftView {
  phase: Phase
  draft?: DraftPage
  request?: RequestPage
  /** A call that failed or was refused, in words. */
  problem?: { problem: Problem; code?: string; message?: string }
  /** A form refusal, said before anything was sent. */
  formMessage?: string
  /** The id of a request that was waiting when the grant ended. */
  leftOpen?: string
  /** The request was approved and the daemon has not yet said whether the rules were written: the page waits a few reads more. */
  writing?: boolean
}

export interface Actions { send(): void; cancel(): void }

function node(doc: Doc, tag: string, text?: string, cls?: string): El {
  const el = doc.createElement(tag)
  if (text !== undefined) el.textContent = text
  if (cls !== undefined) el.className = cls
  return el
}

function problemText(p: NonNullable<DraftView["problem"]>): string {
  return p.problem === "refused" ? refusedText(p.code, p.message) : problemTextFor(p.problem, p.message)
}

function button(doc: Doc, label: string, onClick: () => void, disabled: boolean): El {
  const b = node(doc, "button", label, "tbtn")
  b.setAttribute("type", "button")
  b.disabled = disabled
  b.addEventListener("click", onClick)
  return b
}

/** A call the operator started is on its way: the controller would drop another press, so the buttons say so. */
const onItsWay = (p: Phase): boolean => p === "preparing" || p === "sending" || p === "cancelling"

function draftNodes(doc: Doc, v: DraftView, d: DraftPage, act: Actions): El[] {
  const out: El[] = [node(doc, "h2", "Prepared change")]
  out.push(node(doc, "p", SEND_NOTE, "note send-note"))
  for (const s of draftSections(d)) {
    const art = node(doc, "article", undefined, "entry draft-section")
    art.append(node(doc, "h3", s.title))
    if (s.pre) art.append(node(doc, "pre", s.lines.join("\n"), "block"))
    else {
      const ul = node(doc, "ul")
      for (const line of s.lines) ul.append(node(doc, "li", line))
      art.append(ul)
    }
    out.push(art)
  }
  if (d.cut) out.push(node(doc, "p", CUT_NOTE, "warn"))
  out.push(node(doc, "p", DRAFT_LIFE_NOTE, "note"))
  const waiting = v.request?.status === "pending"
  out.push(button(doc, v.phase === "sending" ? "Sending…" : "Send for confirmation", act.send, onItsWay(v.phase) || waiting))
  if (waiting) out.push(node(doc, "p", "A request sent from this panel is still waiting: answer it, cancel it or let it expire before sending another.", "note"))
  return out
}

function requestNodes(doc: Doc, v: DraftView, r: RequestPage, act: Actions): El[] {
  const out: El[] = [node(doc, "h2", "Request")]
  const art = node(doc, "article", undefined, "entry request")
  const ul = node(doc, "ul")
  for (const line of requestLines(r, v.writing === true)) ul.append(node(doc, "li", line))
  art.append(ul)
  out.push(art)
  if (r.status === "pending") out.push(button(doc, v.phase === "cancelling" ? "Cancelling…" : "Cancel this request", act.cancel, onItsWay(v.phase)))
  return out
}

/** Replaces what `host` shows. Called again at every change. */
export function paintDraft(doc: Doc, host: El, v: DraftView, act: Actions): void {
  const nodes: El[] = []
  if (v.formMessage !== undefined) nodes.push(node(doc, "div", v.formMessage, "problem"))
  if (v.problem !== undefined) nodes.push(node(doc, "div", problemText(v.problem), "problem"))
  if (v.leftOpen !== undefined) nodes.push(node(doc, "div", leftOpenText(v.leftOpen), "warn"))
  if (v.phase === "preparing") nodes.push(node(doc, "div", "Preparing…", "empty"))
  if (v.draft !== undefined) nodes.push(...draftNodes(doc, v, v.draft, act))
  if (v.request !== undefined) nodes.push(...requestNodes(doc, v, v.request, act))
  if (v.draft === undefined && v.request === undefined && v.problem === undefined && v.formMessage === undefined && v.leftOpen === undefined && v.phase !== "preparing") {
    nodes.push(node(doc, "div", `${NOT_YET} ${FORGOTTEN_NOTE}`, "empty"))
  }
  host.replaceChildren(...nodes)
}
