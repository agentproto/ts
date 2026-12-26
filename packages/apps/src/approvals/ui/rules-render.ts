/**
 * What the Rules tab shows, as HTML strings built from `rules-read.ts`. Pure: no network, no DOM. Every value that came from the daemon goes
 * through `esc`; nothing is ever trusted as markup. A list is never silently empty: it says why, and says what could not be read.
 */
import { NOTIFY_UNSEEN_NOTE } from "./draft-model.js"
import { esc } from "./render.js"
import type { Problem } from "./rules-client.js"
import type { Exception, HandLine, LayerLine, PreviewPage, Provenance, Responder, RuleLine, RulesPage } from "./rules-read.js"

export const PANEL_COMMAND = "agentproto approvals panel"
const AGAIN = `Run \`${PANEL_COMMAND}\` in your own terminal to open it again.`

/** What the tab says when it has no grant, or when a read failed. A failure never reads as "no rules". */
export function problemTextFor(problem: Problem, message?: string): string {
  switch (problem) {
    case "required": return `The rules are read by the operator only. To open this tab, run \`${PANEL_COMMAND}\` in your own terminal. The other tabs work as they are.`
    case "code-used": return `The address that opened this page was already used. ${AGAIN}`
    case "code-expired": return `The code in the address that opened this page has expired (it lasts one minute). ${AGAIN}`
    case "code-invalid": return `The daemon did not recognize the code in the address that opened this page (it may have been restarted). ${AGAIN}`
    case "ended": return `The 15 minutes of this read have ended, and the rules shown were removed. ${AGAIN}`
    case "invalid": return `The daemon no longer accepts this read (it may have been restarted), and the rules shown were removed. ${AGAIN}`
    case "old": return "This daemon is too old to show the rules here. Update the daemon."
    case "unreadable": return "The daemon answered something this page could not read."
    case "bad-input": return message !== undefined && message !== "" ? message : "The daemon refused what was typed."
    case "code-lost": return `The read that carried the code failed, and the code is spent. ${AGAIN}`
    default: return "The rules could not be read. Try again."
  }
}

/** Said under the tab whatever it shows: the read lives in this page only. */
export const GRANT_NOTE = "This read lasts 15 minutes and lives in this page only: reloading it ends it."

const provenanceText = (p: Provenance): string =>
  p.state === "sealed" ? `Sealed by ${p.author} through ${p.channel} on ${p.sealedAt}. The seal keeps one author and one date for the whole set: who wrote each rule, and when, is not recorded.`
  : p.state === "absent" ? "No rules are sealed."
  : `The seal cannot be read: ${p.reason}.`

const stepsText = (steps: Responder[]): string => steps.map(s => `${s.text}${s.timeoutMs !== undefined ? ` (${Math.round(s.timeoutMs / 1000)} s)` : ""}`).join(", ")
const exceptionText = (e: Exception): string => (e.kind === "none" ? "none: the refusal admits no exception" : `may be admitted by ${stepsText(e.steps)}`)

function dl(rows: Array<[string, string]>): string {
  return `<dl>${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl>`
}

function conditionRows(r: { condition?: string; rejected?: string }): Array<[string, string]> {
  return [
    ...(r.condition !== undefined ? [["Condition", r.condition] as [string, string]] : []),
    ...(r.rejected !== undefined ? [["Cannot be read", r.rejected] as [string, string]] : []),
  ]
}

/** The word on a rule's card: a conditional rule never reads as a plain verdict, and an unreadable one has none. */
function tagOf(r: { verdict: string; condition?: string; rejected?: string }): string {
  if (r.rejected !== undefined) return `<span class="tag">cannot be read</span>`
  return `<span class="tag verdict-${esc(r.verdict)}">${esc(r.verdict)}${r.condition !== undefined ? " if" : ""}</span>`
}

export function renderRule(r: RuleLine): string {
  const rows: Array<[string, string]> = [["Layer", `${r.layer} (${r.layerKind})`]]
  rows.push(...conditionRows(r))
  // Only an `ask` asks: an `allow` or a `notify` asks nobody, and a `deny` shows the responders only when some are written on it.
  if (r.rejected !== undefined) rows.push(["Its calls", r.verdict === "deny" ? "are refused" : "ask the owner at least"])
  else if (r.verdict === "ask" || (r.verdict === "deny" && r.responders !== undefined)) rows.push(["Asks", r.responders !== undefined ? stepsText(r.responders) : "no responder of its own: the layer's, or the default, answers"])
  if (r.verdict === "notify" && r.rejected === undefined) {
    rows.push(["Notifies", `you, with a notice; nobody is asked. ${NOTIFY_UNSEEN_NOTE}`])
    if (r.responders !== undefined || r.exception !== undefined || r.timeoutMs !== undefined) rows.push(["No effect", "the responders, exception or timeout written on a notify"])
  } else {
    if (r.exception !== undefined) rows.push(["Exception", exceptionText(r.exception)])
    if (r.timeoutMs !== undefined) rows.push(["Times out after", `${Math.round(r.timeoutMs / 1000)} s`])
  }
  const flags = [...(r.legacy ? ["read from an older setting, not written as a rule"] : []), ...(!r.understood ? ["not understood: kept as written, never applied"] : [])]
  if (flags.length > 0) rows.push(["Note", flags.join("; ")])
  // A rule written as a rule (not read from an older setting) can be removed: this prepares a draft to read, and removes nothing.
  const removal = r.understood && !r.legacy && !r.listed ? `<button type="button" class="tbtn prepare-removal" data-layer-kind="${esc(r.layerKind)}" data-layer="${esc(r.layer)}" data-target="${esc(r.target)}">Prepare the removal</button>` : ""
  return `<article class="entry rule" data-rule="${esc(r.id)}"><h3>${esc(r.target)}</h3>${tagOf(r)}${dl(rows)}${removal}</article>`
}

export function renderLayer(l: LayerLine): string {
  const rows: Array<[string, string]> = [["Kind", l.kind]]
  if (l.extends !== undefined) rows.push(["Extends", l.extends])
  if (l.star !== undefined) rows.push(["Everything else", l.star])
  if (l.responders !== undefined) rows.push(["Asks", stepsText(l.responders)])
  if (l.exception !== undefined) rows.push(["Exception", exceptionText(l.exception)])
  return `<article class="entry layer"><h3>${esc(l.name)}</h3>${dl(rows)}</article>`
}

export function renderHand(h: HandLine): string {
  const flags = [...(h.legacy ? ["read from an older setting"] : []), ...(!h.understood ? ["not understood"] : [])]
  return `<article class="entry hand"><h3>${esc(h.target)}</h3>${tagOf(h)}${dl([["Layer", h.layer], ...conditionRows(h), ["What it does", h.effect], ...(flags.length > 0 ? [["Note", flags.join("; ")] as [string, string]] : [])])}</article>`
}

const note = (t: string, cls = "empty"): string => `<div class="${cls}">${esc(t)}</div>`
const count = (n: number, what: string): string => `${n} ${what}${n === 1 ? "" : "s"}`

/** Why no rule is shown, said whenever none is. */
export function noRulesText(p: RulesPage): string {
  if (!p.configurationReadable) return "No rule could be shown: the configuration cannot be read."
  if (p.provenance.state === "absent") return "No rule is sealed, so no rule is shown."
  if (p.provenance.state === "corrupt") return "No rule could be shown: the seal cannot be read."
  return "The sealed set holds no rule."
}

/** Why no layer is shown, said whenever none is. */
export function noLayersText(p: RulesPage): string {
  if (!p.configurationReadable) return "No layer could be shown: the configuration cannot be read."
  if (p.provenance.state === "absent") return "No rule is sealed, so there is no layer to show."
  if (p.provenance.state === "corrupt") return "No layer could be shown: the seal cannot be read."
  return "The sealed set holds no layer."
}

export function renderRules(p: RulesPage): string {
  const out: string[] = [note(provenanceText(p.provenance), "prov")]
  for (const w of p.words) out.push(note(w, "warn"))
  for (const r of p.reports) out.push(note(r, "warn"))
  out.push(`<h2>Sealed rules</h2>`)
  // Said whenever no row is shown, unless the rows that exist could not be read: "holds no rule" would then be false.
  if (p.rules.length > 0) out.push(p.rules.map(renderRule).join(""))
  else if (p.unreadableRules === 0) out.push(note(noRulesText(p)))
  if (p.unreadableRules > 0) out.push(note(`${count(p.unreadableRules, "rule")} could not be read and ${p.unreadableRules === 1 ? "is" : "are"} not shown.`))
  out.push(`<h2>Layers</h2>`)
  if (p.layers.length > 0) out.push(p.layers.map(renderLayer).join(""))
  else if (p.unreadableLayers === 0) out.push(note(noLayersText(p)))
  if (p.unreadableLayers > 0) out.push(note(`${count(p.unreadableLayers, "layer")} could not be read and ${p.unreadableLayers === 1 ? "is" : "are"} not shown.`))
  out.push(`<h2>Written by hand in the configuration</h2>`)
  if (p.hand.state === "none") out.push(note("None."))
  else if (p.hand.state === "unreadable") out.push(note(`The configuration's own rules cannot be read: ${p.hand.reason}.`))
  else {
    out.push(p.hand.rules.length > 0 ? p.hand.rules.map(renderHand).join("") : note("None that could be read."))
    if (p.hand.unreadable > 0) out.push(note(`${count(p.hand.unreadable, "rule")} could not be read and ${p.hand.unreadable === 1 ? "is" : "are"} not shown.`))
  }
  return out.join("")
}

/** Every answer of the preview is given on the agent and the tool alone: the page sends no input and no command. */
const JUDGING = "judging by the agent and the tool alone"
/**
 * Said in "cannot judge" whatever the daemon lists. The page gives the daemon neither the input of the tool nor its command, so a rule that
 * looks at a field (`[field]`) or at a pattern (`(pattern)`) is not evaluated, and a call such a rule would refuse can read "Would pass".
 */
export const NO_INPUT_NOTE = "no input and no command were given, so the rules that look at them were not evaluated"

export function decisionText(p: PreviewPage): string {
  const d = p.decision
  if (d.kind === "pass") return `Would pass, ${JUDGING}${d.ruleIds.length > 0 ? `, by ${d.ruleIds.join(", ")}` : ""}.${d.notice === true ? ` A notice would be written for you. ${NOTIFY_UNSEEN_NOTE}` : ""}`
  if (d.kind === "refuse") {
    const lift = d.final ? " This refusal is final: no exception can lift it." : d.exception === "none" ? " No exception can be admitted." : d.exception.length > 0 ? ` An exception may be admitted by ${d.exception.join(", ")}.` : ""
    return `Would be refused (${d.code}), ${JUDGING}${d.rule !== undefined ? `, by ${d.rule}` : ""}.${lift}`
  }
  if (d.kind === "ask") return `Would ask ${d.responders.length > 0 ? d.responders.join(", ") : "the owner"}, ${JUDGING}${d.fromDefaults ? " (the default responders)" : ""}${d.rule !== undefined ? `, by ${d.rule}` : ""}.${d.reason !== "" ? ` ${d.reason}` : ""}`
  return `The rules do not decide this call, ${JUDGING}: it keeps its existing path.`
}

export function renderPreview(p: PreviewPage): string {
  const own = p.noOwnRule === "unknown" ? "Whether a rule is written for this agent could not be established: the rules could not be read in full." : p.noOwnRule ? (p.note ?? "No rule is written for this agent.") : "A rule is written for this agent."
  const list = (items: string[]): string => `<ul>${items.map(i => `<li>${esc(i)}</li>`).join("")}</ul>`
  return [
    `<article class="entry preview"><h3>${esc(p.agent)} → ${esc(p.target)}</h3><p class="decision">${esc(decisionText(p))}</p><p>${esc(own)}</p></article>`,
    ...p.reports.map(r => note(r, "warn")),
    ...p.notes.map(n => note(n, "warn")),
    `<h4>This preview takes for granted</h4>${list(p.assumed)}`,
    `<h4>This preview cannot judge</h4>${list([NO_INPUT_NOTE, ...p.notForeseen])}`,
  ].join("")
}
