/**
 * What the Rules tab says about a change it prepares, as plain data: lines of text, no markup, no DOM, no network.
 * Everything here is shown as text only (see `draft-view.ts`). The words follow the terminal command's rules: a result never says
 * "nothing was written" unless the daemon said so, and the page never says a rule was changed by anything it did itself.
 */
import type { DraftPage, GestureView, RequestPage, Verdict } from "./draft-read.js"

/** The most the daemon takes of a gesture (its own ceilings; the form refuses before sending what it would refuse). */
export const FORM_LIMITS = { body: 16_384, target: 200, name: 120, responders: 8, responder: 200, previewAgent: 120, previewTarget: 200 } as const

export const SEND_NOTE = "Sending writes nothing. It asks for your confirmation, on your phone or at the terminal: until you confirm, the rules stay as they are."
export const CUT_NOTE = "This view is cut. The whole change is read when you confirm it, on the phone or at the terminal. Sending stays possible: nothing is approved here."
export const GRANT_LIFE_NOTE = "This read lasts 15 minutes. The request may outlive it: it can still be answered, or left to expire."
export const DRAFT_LIFE_NOTE = "A draft is kept ten minutes."
export const FORGOTTEN_NOTE = "Nothing of yours is kept here: another read of the rules, or a restart, shows no draft and no request."
/** Said when the grant ended while a request this panel sent was still waiting: the request is not cancelled by that. */
export const leftOpenText = (id: string): string => `A request this panel sent (${id}) may still be waiting. It can still be answered at the terminal with: ${confirmCommand(id)} Or it can be left to expire. Nothing is written until it is confirmed.`
export const EVERYONE_NOTE = "This rule is for every agent, not for one: it applies to all of them."
export const CHOOSE_LAYER = "Choose who the rule is for: every agent, a group, or one agent."
/** Said while the daemon is writing the rules after an approval: the result is not known yet. */
export const WRITING_NOTE = "Approved. The daemon is writing the rules…"
export const NOT_YET = "This page shows no draft yet. Prepare a change with the form, or from a rule."

/** Said wherever `notify` is chosen or previewed: nobody is told yet. */
export const NOTIFY_UNSEEN_NOTE = "Notices are kept in notices.json; the inbox does not show them yet."

/** The line beside the form's verdict: empty when there is nothing to say. */
export const notifyNoteFor = (verdict: string): string => (verdict === "notify" ? NOTIFY_UNSEEN_NOTE : "")

export const confirmCommand = (id: string): string => `agentproto approvals confirm ${id}`

const layerText = (g: GestureView): string => (g.layer.kind === "defaults" ? "every agent (defaults)" : `${g.layer.kind} ${g.layer.name}`)

/** The change in one sentence. */
export function gestureText(g: GestureView): string {
  if (g.kind === "remove") return `Remove the rule for ${g.target} from ${layerText(g)}`
  const extra = [
    ...(g.responders !== undefined && g.responders.length > 0 ? [`asking ${g.responders.join(", ")}`] : []),
    ...(g.exception === "none" ? ["with no exception"] : g.exception !== undefined ? [`with exception ${g.exception.join(", ")}`] : []),
  ]
  return `Set ${g.target} to ${g.verdict} for ${layerText(g)}${extra.length > 0 ? `, ${extra.join(", ")}` : ""}`
}

export interface Section { title: string; lines: string[]; /** Shown as a block of text, line breaks kept. */ pre?: true }

/** What a prepared draft shows, in the order it is read. */
export function draftSections(d: DraftPage): Section[] {
  // A rule for every agent says so first, before anything else is read.
  const out: Section[] = d.gesture.layer.kind === "defaults" ? [{ title: "Who it reaches", lines: [EVERYONE_NOTE] }] : []
  out.push({ title: "The change", lines: [gestureText(d.gesture), ...(d.gesture.verdict === "notify" ? [NOTIFY_UNSEEN_NOTE] : [])] })
  const diffLines = (x: DraftPage["diff"]): string[] => [
    ...x.loosens.map(l => `Loosens: ${l}`), ...x.tightens.map(l => `Tightens: ${l}`), ...x.other.map(l => `Other: ${l}`), ...x.wide.map(l => `Reaches many: ${l}`),
    ...(x.more > 0 ? [`and ${x.more} more not shown`] : []),
  ]
  const lines = diffLines(d.diff)
  out.push({ title: "What changes in the rules", lines: lines.length > 0 ? lines : ["The daemon listed no difference."] })
  if (d.preview !== undefined) {
    const p = d.preview
    out.push({ title: `What the gate says, for ${p.agent} calling ${p.target}`, lines: [`Before: ${p.before}`, `After: ${p.after}`, p.unchanged ? "The answer for this agent and this tool is the same." : "The answer for this agent and this tool changes.", p.because] })
  } else out.push({ title: "What the gate says", lines: ["No agent and tool were named, so the change was not tried on the gate. Name them to see the answer before and after."] })
  out.push({ title: "Not judged here", lines: d.notJudged })
  if (d.copyDiff !== undefined) {
    const c = diffLines(d.copyDiff)
    out.push({ title: "Lost from the configuration's copy", lines: ["The configuration holds rules the sealed set does not. Writing this change would replace them:", ...c] })
  }
  out.push({ title: d.cut ? "The block that would be sealed (cut)" : "The block that would be sealed", lines: [d.block], pre: true })
  return out
}

/** What a request says, line by line. `phone: false` names the terminal command in full. */
export function requestLines(r: RequestPage, writing = false): string[] {
  if (writing && r.status === "approved" && r.outcome === undefined) return [WRITING_NOTE]
  if (r.status === "pending") {
    const how = r.phone
      ? `Answer it on your phone (the card), or at the terminal with: ${confirmCommand(r.id)}`
      : `It can only be answered at the terminal, with: ${confirmCommand(r.id)}`
    return [`Sent, and waiting for your answer. Nothing is written until you confirm.`, how, ...(r.expiresAt !== undefined ? [`It expires at ${r.expiresAt}.`] : []), GRANT_LIFE_NOTE]
  }
  return [outcomeWords(r)]
}

/** What came of the answer, in words: never "nothing was written" when the daemon did not say so. */
export function outcomeWords(r: RequestPage): string {
  if (r.status === "approved") {
    const o = r.outcome
    if (o === undefined) return "The daemon did not say whether the rules were written: look at the rules (reload the tab) before relying on either."
    const why = [o.reason, o.message].filter((x): x is string => x !== undefined).join(": ")
    if (o.applied) return `Approved and written: the sealed rules are the new ones.${why !== "" ? ` Warning, ${why}.` : ""}`
    return `Approved, but nothing was written${why !== "" ? `: ${why}` : ""}.`
  }
  if (r.status === "denied") return "Refused: nothing was written."
  if (r.status === "cancelled") return "Cancelled: nothing was written by this answer."
  return `The request ended as ${r.status}: nothing was written by this answer.`
}

/** Why a draft call was refused, in words that say what is true: the draft call itself never changes a rule. */
export function refusedText(code: string | undefined, message: string | undefined): string {
  const said = message !== undefined && message !== "" ? message : "The daemon refused it."
  return `${said}${code !== undefined ? ` (${code})` : ""} Nothing was changed by this call.`
}

// ── the form ──────────────────────────────────────────────────────────────────────────────

export interface FormValues {
  kind: "set" | "remove"
  /** Empty until chosen: a form never starts on "every agent". */
  layerKind: "" | "defaults" | "group" | "agent"
  layerName: string
  target: string
  verdict: Verdict
  /** One per line, or separated by commas. Only with `ask`. */
  responders: string
  /** Empty, `none`, or names. Only with `deny`. */
  exception: string
  previewAgent: string
  previewTarget: string
}

export const EMPTY_FORM: FormValues = { kind: "set", layerKind: "", layerName: "", target: "", verdict: "ask", responders: "", exception: "", previewAgent: "", previewTarget: "" }

const names = (raw: string): string[] => raw.split(/[\n,]/).map(x => x.trim()).filter(x => x !== "")

export type Gesture = Record<string, unknown>
export type FormResult = { ok: true; gesture: Gesture } | { ok: false; message: string }

/** The gesture a form makes, or what to fix: the page refuses what it can see is wrong (a missing or too long value) before anything is sent; the daemon judges the rest. */
export function gestureOfForm(f: FormValues): FormResult {
  const bad = (message: string): FormResult => ({ ok: false, message })
  const target = f.target.trim()
  if (target === "") return bad("Name the tool, or a pattern of tools.")
  if (target.length > FORM_LIMITS.target) return bad(`A pattern is at most ${FORM_LIMITS.target} characters.`)
  if (f.layerKind === "") return bad(CHOOSE_LAYER)
  const layerName = f.layerName.trim()
  if (f.layerKind !== "defaults") {
    if (layerName === "") return bad(`Name the ${f.layerKind}.`)
    if (layerName.length > FORM_LIMITS.name) return bad(`A name is at most ${FORM_LIMITS.name} characters.`)
  }
  const layer = f.layerKind === "defaults" ? { kind: "defaults" } : { kind: f.layerKind, name: layerName }
  const agent = f.previewAgent.trim(), ptarget = f.previewTarget.trim()
  if (agent.length > FORM_LIMITS.previewAgent) return bad(`The agent to try is at most ${FORM_LIMITS.previewAgent} characters.`)
  if (ptarget.length > FORM_LIMITS.previewTarget) return bad(`The tool to try is at most ${FORM_LIMITS.previewTarget} characters.`)
  const preview = agent !== "" || ptarget !== "" ? { preview: { ...(agent !== "" ? { agent } : {}), ...(ptarget !== "" ? { target: ptarget } : {}) } } : {}
  let gesture: Gesture
  if (f.kind === "remove") gesture = { kind: "remove", layer, target, ...preview }
  else {
    const responders = f.verdict === "ask" ? names(f.responders) : []
    if (responders.length > FORM_LIMITS.responders) return bad(`At most ${FORM_LIMITS.responders} responders.`)
    if (responders.some(r => r.length > FORM_LIMITS.responder)) return bad(`A responder is at most ${FORM_LIMITS.responder} characters.`)
    const ex = f.verdict === "deny" ? f.exception.trim() : ""
    const exceptions = ex === "" || ex === "none" ? [] : names(ex)
    if (exceptions.length > FORM_LIMITS.responders) return bad(`At most ${FORM_LIMITS.responders} names in an exception.`)
    if (exceptions.some(r => r.length > FORM_LIMITS.responder)) return bad(`A name in an exception is at most ${FORM_LIMITS.responder} characters.`)
    gesture = {
      kind: "set", layer, target, verdict: f.verdict,
      ...(responders.length > 0 ? { responders } : {}),
      ...(ex === "none" ? { exception: "none" } : exceptions.length > 0 ? { exception: exceptions } : {}),
      ...preview,
    }
  }
  if (new TextEncoder().encode(JSON.stringify(gesture)).length > FORM_LIMITS.body) return bad("This change is too large to prepare here.")
  return { ok: true, gesture }
}

/** A form that starts a removal: a draft is prepared, nothing is removed. */
export function removalForm(rule: { layerKind: string; layer: string; target: string }): FormValues | undefined {
  const kind = rule.layerKind
  if (kind !== "defaults" && kind !== "group" && kind !== "agent") return undefined
  return { ...EMPTY_FORM, kind: "remove", layerKind: kind, layerName: kind === "defaults" ? "" : rule.layer, target: rule.target }
}

/**
 * The key the rules read for an agent, from the operator reference the daemon recognised for a session: `operator:drafter` and `ws://operators/drafter` give `drafter`,
 * `operator:drafter@acme/ws` gives `drafter@acme/ws`. The rules keep an agent under its reference WITHOUT the scheme, and refuse any other spelling.
 * Anything that is not a well formed reference gives nothing: the page then does not guess.
 */
const SLUG = "[a-z][a-z0-9_-]*"
const COMPACT = new RegExp(`^operator:(${SLUG}(?:@[A-Za-z0-9][A-Za-z0-9._-]*/[A-Za-z0-9][A-Za-z0-9._-]*)?)$`)
const WS = new RegExp(`^ws://operators/(${SLUG})$`)
export function agentKeyOf(operator: string): string | undefined {
  const m = COMPACT.exec(operator) ?? WS.exec(operator)
  return m?.[1] !== undefined && m[1].length <= FORM_LIMITS.name ? m[1] : undefined
}

/**
 * The form a card starts: the verdict asked for, on the tool the request names. Never sent: the operator reads the draft first.
 * The rule is for one agent only when the daemon recognised the operator of the session that asked (`operator`); the layer is then that operator's key.
 * Without it (a label, a declared operator, a title: none of them is what the rules judge) who it is for is left to be chosen.
 */
export function cardForm(v: Verdict, target: string, operator?: string): FormValues {
  const key = operator !== undefined ? agentKeyOf(operator) : undefined
  return { ...EMPTY_FORM, kind: "set", verdict: v, target, ...(key !== undefined ? { layerKind: "agent" as const, layerName: key, previewAgent: key, previewTarget: target } : { previewTarget: target }) }
}
