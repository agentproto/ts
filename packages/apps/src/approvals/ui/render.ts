/**
 * What the approvals panel shows, as HTML strings built from the daemon's inbox. Pure: no network, no DOM. The text of a request is
 * cleaned by the reader (`cleanText`) and escaped here; nothing in an entry is ever trusted as markup.
 */
import { cleanText, describePreview, FULL, labelOfValue, type InboxEntry, type InboxPage, type SingleRequestView } from "@agentproto/approval-ui/read"
import { agentKeyOf } from "./draft-model.js"

export type Tab = "pending" | "questions" | "history"

export function esc(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
}

/** The entries one tab shows. Waiting: everything that waits but the questions. Questions: the held questions. History: what the daemon sent for it. */
export function entriesOf(page: InboxPage, tab: Tab): InboxEntry[] {
  if (tab === "history") return page.items
  return page.items.filter(e => (tab === "questions" ? e.source === "question" : e.source !== "question"))
}

const REASONS: Record<string, string> = {
  "harness-prompt": "The harness asked for permission",
  "agent-question": "The agent asked a question",
  "plan-approval": "The agent proposes a plan to approve",
}

export function reasonText(reason: string | undefined): string {
  if (reason !== undefined && Object.hasOwn(REASONS, reason)) return REASONS[reason]!
  return labelOfValue(undefined, "reason", reason).text
}

/** The one line a person reads first. Never empty. */
export function titleOf(e: InboxEntry): string {
  if (e.approval?.withheld !== undefined) return "A request of an app served on its own address. Its content is not shown here: open it in the app."
  if (e.unreadableContent) return "This entry could not be read."
  const text = e.approval?.title || e.prompt?.title || e.prompt?.text || e.prompt?.toolName
  if (text === undefined || text.trim() === "") return "Untitled request"
  const clean = cleanText(text, 200)
  // A title the page shortens says so: a reader must never take a cut for the whole of what was asked.
  return cleanText(text, 10_000) === clean ? clean : `${clean.replace(/…$/, "")} (cut: the whole title does not fit here)`
}

/** When it was opened, in the reader's own words; an unreadable date is shown as it is. */
export function whenOf(iso: string | undefined): string {
  if (iso === undefined || iso === "") return "unknown"
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? cleanText(iso, 40) : d.toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC")
}

/** WHERE to answer. The panel itself never decides, and links nothing that does. */
export function whereOf(e: InboxEntry): string {
  if (e.state !== "pending") return "Nothing left to answer."
  if (e.approval?.withheld !== undefined) return "In the app it belongs to."
  if (e.source === "harness-permission" || e.source === "question") {
    return e.sessionId !== undefined ? `In the session ${cleanText(e.sessionId, 80)}.` : "In the session that asked."
  }
  return "Where the request was sent to you (a message, or its View page). This panel does not decide."
}

export function decidedByText(e: InboxEntry): string | undefined {
  const d = e.decidedBy
  if (!d) return undefined
  const who = d.kind === "owner" ? "the owner" : d.kind === "delegate" ? `a delegate${d.operator ? ` of ${cleanText(d.operator, 80)}` : ""}` : "not established"
  return `${who}${d.channel ? ` (${cleanText(d.channel, 40)})` : ""}`
}

export function renderEntry(e: InboxEntry, tab: Tab, options: { prepare?: boolean } = {}): string {
  const withheld = e.approval?.withheld !== undefined
  const state = labelOfValue(undefined, "state", e.state).text
  const rows: Array<[string, string]> = [
    ["Why", reasonText(e.reason)],
    ["State", state],
    ["Opened", whenOf(e.openedAt)],
  ]
  if (withheld && e.approval?.appId !== undefined) rows.push(["App", cleanText(e.approval.appId, 120)])
  const by = decidedByText(e)
  if (by !== undefined) rows.push(["Decided by", by])
  // Only what still waits has somewhere to be answered.
  if (e.state === "pending") rows.push(["Where to answer", whereOf(e)])
  const dl = rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")
  return `<article class="entry${withheld ? " withheld" : ""}" data-id="${esc(e.id)}"><h3>${esc(titleOf(e))}</h3><span class="tag">${esc(e.source)}</span><dl>${dl}</dl>${options.prepare === false ? "" : cardButtons(e)}</article>`
}

/** The tool a waiting request names, when it names one: a rule for it is prepared from the Rules tab, never sent from here. */
export function cardTarget(e: InboxEntry): string | undefined {
  // Not on a change to the rules: a rule about a rule change makes no sense.
  const t = e.state === "pending" && e.approval?.withheld === undefined && !e.unreadableContent && e.approval?.kind !== "rules_change" ? e.approval?.target : undefined
  return t !== undefined && t.trim() !== "" && t.length <= 200 ? t : undefined
}

/** Three buttons that open the Rules tab's form with the tool filled in. They prepare a draft for reading: no rule is written, and nothing is sent. */
function cardButtons(e: InboxEntry): string {
  const t = cardTarget(e)
  if (t === undefined) return ""
  // The agent is the OPERATOR the daemon recognised for the session that asked (`originOperator`, which the reader keeps only for a request a session opened): the rules are judged on it.
  // Never the session's label (`agentId`), a declared operator or a title: they are not what the rules judge, and a rule written for them would apply to someone else, or no one.
  const r = e.approval?.requester
  const operator = r?.kind === "session" && r.operator !== undefined && agentKeyOf(r.operator) !== undefined ? r.operator : undefined
  const who = operator !== undefined ? ` data-agent="${esc(operator)}"` : ""
  const b = (v: string, label: string): string => `<button type="button" class="tbtn prepare-rule" data-verdict="${v}" data-target="${esc(t)}"${who}>${esc(label)}</button>`
  return `<div class="prepare"><span class="note">Prepare a rule for this tool (writes nothing; you read it first):</span> ${b("allow", "Prepare: always allow")}${b("deny", "Prepare: always refuse")}${b("ask", "Prepare: hand it to…")}</div>`
}

export function emptyText(tab: Tab): string {
  return tab === "history" ? "No decided request." : tab === "questions" ? "No question is waiting." : "Nothing is waiting."
}

export function renderList(entries: InboxEntry[], tab: Tab): string {
  return entries.length === 0 ? `<div class="empty">${esc(emptyText(tab))}</div>` : entries.map(e => renderEntry(e, tab)).join("")
}

/** What the page says when the list could not be read. A failure never reads as an empty list. */
export function problemText(kind: "too-old" | "forbidden" | "error" | "unreadable", status?: number): string {
  switch (kind) {
    case "too-old": return "This daemon is too old to list approvals here. Update the daemon."
    case "forbidden": return "This page may not read the list. Open it directly on this computer, in a browser that opens *.localhost addresses."
    case "unreadable": return "The daemon answered something this page could not read."
    default: return `The list could not be read${status ? ` (HTTP ${status})` : ""}. Try again.`
  }
}

/** Said when entries were listed that this page could not read: the list is then never given as empty or complete. */
export const unreadableText = (n: number): string => `${n} ${n === 1 ? "entry" : "entries"} could not be read and ${n === 1 ? "is" : "are"} not shown.`

/** Said when the daemon has more entries than were read: the list is never given as complete. */
export const MORE_NOTE = "More entries remain than were read. Load more to see the rest."

export const HISTORY_NOTE = "Decided requests, newest opened first. The order is the opening date, not the date of the decision. Held prompts and questions keep no history."

/**
 * What the page says about the request it was opened for. A person who followed a link to one request always reads what
 * became of it: waiting, passed, refused, expired, withdrawn, or not readable here. Never an empty list.
 */
export function singleNote(view: SingleRequestView): string {
  switch (view.kind) {
    case "unknown": return "This daemon does not know this request."
    case "forbidden": return "This page may not read this request. Open it where it was sent to you."
    case "unreadable": return "The daemon answered something this page could not read."
    case "error": return `This request could not be read${view.status !== undefined ? ` (HTTP ${view.status})` : ""}. Try again.`
    default: return stateNote(view.entry.state)
  }
}

/** The state of one request, in one sentence a person can act on. A state this page has not seen is shown as it is. */
export function stateNote(state: string | undefined): string {
  switch (state) {
    case "pending": return "Waiting for an answer. Nothing runs before you answer it where it was sent to you."
    case "approved": return "Already answered: approved."
    case "denied": return "Already answered: refused. Nothing was run."
    case "expired": return "Expired: nothing was launched."
    case "cancelled": return "Withdrawn: nothing was launched."
    default: return `State: ${state !== undefined && state !== "" ? cleanText(state, 40) : "unknown"}.`
  }
}

/**
 * The one request a card's link names, with its state in clear, and — when the page was given what it takes — the two answers
 * under the act it displayed. The note follows the panel: a request waiting for an answer this page can take says so, instead of
 * sending the reader back to a chat they are already in.
 */
export function renderSingle(view: SingleRequestView, panel: DecisionPanel = { kind: "none" }): string {
  // No answer under an act that is not all there: what is missing is exactly what the reader could not judge.
  if (panel.kind === "ask" && view.kind === "shown" && !actIsWhole(view.entry)) panel = { kind: "none", note: "Part of this request cannot be shown here, so it cannot be answered here." }
  // And no answer under a request that is already over, whatever the caller believes: two buttons here would answer nothing,
  // and the reader would learn from a refusal what the page already knew. The guard sits in the renderer so that no caller can
  // forget it; the note below then says what the request became.
  if (panel.kind === "ask" && (view.kind !== "shown" || view.entry.state !== "pending")) panel = { kind: "none" }
  const asking = panel.kind === "ask"
  // Nothing to show, and the daemon said why (a refusal, "too many attempts"): its sentence takes the note's place, so the reader
  // does not read the page's own guess — "this page may not read this request", which is the tunnel working as intended — beside
  // the daemon's answer.
  const said = view.kind !== "shown" && panel.kind === "none" ? panel.note : undefined
  const note = `<p class="note" data-single-note>${esc(said ?? (asking ? "Waiting for your answer. Nothing runs before you answer." : singleNote(view)))}</p>`
  // Nothing to show: the daemon's sentence, when it gave one, is already above, and is not said twice.
  if (view.kind !== "shown") return `${note}${said === undefined ? renderDecision(panel) : ""}`
  return `${note}${renderEntry(view.entry, "pending", { prepare: false })}${renderAct(view.entry)}${renderDecision(panel)}`
}

/** Whether the page shows everything the request asks: nothing held back, unreadable, cut or left out. */
function actIsWhole(e: InboxEntry): boolean {
  if (e.unreadableContent || e.approval?.withheld !== undefined) return false
  const model = describePreview(e.approval?.preview, titleOf(e), FULL)
  return model.complete && (model.summary !== undefined || model.sections.length > 0) && !titleOf(e).includes("(cut: ")
}

/** What the page offers under the act: nothing, the two answers, or what happened. */
export type DecisionPanel =
  /** Outside Telegram, or a request that is already over: no button, and the page says where it is answered. */
  | { kind: "none"; note?: string }
  | { kind: "ask" }
  | { kind: "state"; text: string }

export function renderDecision(panel: DecisionPanel): string {
  if (panel.kind === "ask") {
    return `<section class="decide" data-decide><button type="button" data-decide-answer="approve">Approve</button><button type="button" data-decide-answer="deny">Refuse</button></section>`
  }
  if (panel.kind === "state") return `<p class="note" data-decide-state>${esc(panel.text)}</p>`
  return panel.note === undefined ? "" : `<p class="note" data-decide-state>${esc(panel.note)}</p>`
}

/**
 * What the request actually asks for: the preview the daemon wrote (summary, sections, links, files), escaped, with every
 * cut announced. A title is written by whoever asked; the act is what the daemon holds, and the page shows it or says it
 * cannot. The rule-preparing buttons are left out here: this page is read, not a place to write a rule.
 */
export function renderAct(e: InboxEntry): string {
  if (e.unreadableContent) return `<section class="act"><p class="note">The content of this request could not be read.</p></section>`
  if (e.approval?.withheld !== undefined) return `<section class="act"><p class="note">What this request asks is held by the app it belongs to: open it there.</p></section>`
  const model = describePreview(e.approval?.preview, titleOf(e), FULL)
  const parts: string[] = []
  if (model.summary !== undefined) parts.push(`<p class="summary">${esc(model.summary.text)}${model.summary.cut ? " (cut)" : ""}</p>`)
  for (const s of model.sections) {
    parts.push(`<section class="act-section"><h4>${esc(s.title)}${s.titleCut ? " (cut)" : ""}</h4><p>${esc(s.text)}${s.textCut ? " (cut)" : ""}</p></section>`)
  }
  if (model.links.length > 0) parts.push(`<ul class="act-links">${model.links.map(l => `<li>${esc(l.label)} — ${esc(l.host)}</li>`).join("")}</ul>`)
  if (model.files.length > 0) parts.push(`<ul class="act-files">${model.files.map(f => `<li>${esc(f)}</li>`).join("")}</ul>`)
  if (parts.length === 0) parts.push(`<p class="note">This request carries no readable text here.</p>`)
  if (!model.complete) parts.push(`<p class="note">Part of this request is not shown here: what is missing is counted, not invented.</p>`)
  return `<section class="act" data-act>${parts.join("")}</section>`
}
