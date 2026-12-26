/**
 * What the Rules tab reads from the daemon, checked field by field. Pure: no network, no DOM. A body that is not what the page expects is
 * `undefined` (the page then says it could not read it); a row that is not what the page expects is counted, never dropped without a word.
 * Every string is cleaned here and escaped where it is shown.
 */
import { cleanText } from "@agentproto/approval-ui/read"

export type Verdict = "allow" | "notify" | "ask" | "deny"
/**
 * The longest identifiers shown whole. A rule id is `<layer>:<pattern>` (a layer name of 120, a pattern of 300), an agent is `operator:` and its key.
 * An identifier longer than that is cut with an ellipsis, so the cut is seen; room is left for what the daemon itself writes.
 */
const ID_MAX = 440
const AGENT_MAX = 140
const TARGET_MAX = 400
/** A condition and the reason a rule cannot be read are shown whole: the daemon bounds a block well under this. */
const CONDITION_MAX = 262_144
const VERDICTS: readonly string[] = ["allow", "notify", "ask", "deny"]

export interface Responder { text: string; timeoutMs?: number }
export type Exception = { kind: "none" } | { kind: "responders"; steps: Responder[] }

export interface RuleLine {
  id: string
  layer: string
  layerKind: string
  target: string
  understood: boolean
  verdict: Verdict
  responders?: Responder[]
  exception?: Exception
  timeoutMs?: number
  legacy: boolean
  /** An entry of a list of rules under one pattern. */
  listed: boolean
  /** The condition of the rule, whole, as text. */
  condition?: string
  /** Why the daemon cannot read the rule: `verdict` is then not what was written. */
  rejected?: string
}
export interface LayerLine { name: string; kind: string; extends?: string; star?: Verdict; responders?: Responder[]; exception?: Exception }
export interface HandLine { id: string; layer: string; target: string; understood: boolean; verdict: Verdict; legacy: boolean; effect: string; condition?: string; rejected?: string }
export type Provenance = { state: "sealed"; author: string; channel: string; sealedAt: string } | { state: "absent" } | { state: "corrupt"; reason: string }
export type HandWritten = { state: "none" } | { state: "unreadable"; reason: string } | { state: "rules"; rules: HandLine[]; unreadable: number }

export interface RulesPage {
  provenance: Provenance
  layers: LayerLine[]
  rules: RuleLine[]
  /** Rows of the sealed rules this page could not read: said on screen, and the list is then never called complete. */
  unreadableRules: number
  unreadableLayers: number
  hand: HandWritten
  reports: string[]
  configurationReadable: boolean
  sealMissing: boolean
  words: string[]
}

type Obj = Record<string, unknown>
const obj = (v: unknown): Obj | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : undefined)
const text = (v: unknown, max = 300): string | undefined => (typeof v === "string" ? cleanText(v, max) : undefined)
const verdictOf = (v: unknown): Verdict | undefined => (typeof v === "string" && VERDICTS.includes(v) ? (v as Verdict) : undefined)
const strings = (v: unknown, max = 600): string[] | undefined => (Array.isArray(v) && v.every(x => typeof x === "string") ? v.map(x => cleanText(x as string, max)) : undefined)

function stepOf(v: unknown): Responder | undefined {
  const o = obj(v)
  if (!o) return undefined
  const who = text(o.who, 120)
  const all = strings(o.all, 120)
  const label = who !== undefined ? who : all !== undefined ? `all of (${all.join(", ")})` : undefined
  if (label === undefined) return undefined
  return { text: label, ...(typeof o.timeoutMs === "number" && Number.isFinite(o.timeoutMs) ? { timeoutMs: o.timeoutMs } : {}) }
}

/** `undefined` when the field is absent; `null` when it is there and not readable. */
function stepsOf(v: unknown): Responder[] | undefined | null {
  if (v === undefined) return undefined
  if (!Array.isArray(v)) return null
  const steps = v.map(stepOf)
  return steps.every(s => s !== undefined) ? (steps as Responder[]) : null
}

function exceptionOf(v: unknown): Exception | undefined | null {
  if (v === undefined) return undefined
  if (v === "none") return { kind: "none" }
  const steps = stepsOf(v)
  return steps === undefined || steps === null ? null : { kind: "responders", steps }
}

/** `null` when a condition or a reason is there and not readable: the row is then not shown as a plain rule. */
function conditionOf(o: Obj): { condition?: string; rejected?: string } | null {
  const out: { condition?: string; rejected?: string } = {}
  if (o.when !== undefined) {
    if (obj(o.when) === undefined) return null
    out.condition = cleanText(JSON.stringify(o.when), CONDITION_MAX)
  }
  if (o.rejected !== undefined) {
    const reason = text(o.rejected, CONDITION_MAX)
    if (reason === undefined) return null
    out.rejected = reason
  }
  return out
}

function ruleOf(v: unknown): RuleLine | undefined {
  const o = obj(v)
  const layer = obj(o?.layer)
  if (!o || !layer) return undefined
  const id = text(o.id, ID_MAX), target = text(o.target), name = text(layer.name, 120), kind = text(layer.kind, 40), verdict = verdictOf(o.verdict)
  if (id === undefined || target === undefined || name === undefined || kind === undefined || verdict === undefined || typeof o.understood !== "boolean") return undefined
  const responders = stepsOf(o.responders)
  const exception = exceptionOf(o.exception)
  const conditional = conditionOf(o)
  if (responders === null || exception === null || conditional === null) return undefined
  return {
    id, layer: name, layerKind: kind, target, understood: o.understood, verdict, legacy: o.legacy === true, listed: o.listed === true, ...conditional,
    ...(responders !== undefined ? { responders } : {}), ...(exception !== undefined ? { exception } : {}),
    ...(typeof o.timeoutMs === "number" && Number.isFinite(o.timeoutMs) ? { timeoutMs: o.timeoutMs } : {}),
  }
}

function layerOf(v: unknown): LayerLine | undefined {
  const o = obj(v)
  if (!o) return undefined
  const name = text(o.name, 120), kind = text(o.kind, 40)
  if (name === undefined || kind === undefined) return undefined
  const star = o.star === undefined ? undefined : verdictOf(o.star)
  const responders = stepsOf(o.responders)
  const exception = exceptionOf(o.exception)
  if ((o.star !== undefined && star === undefined) || responders === null || exception === null) return undefined
  return { name, kind, ...(text(o.extends, 120) !== undefined ? { extends: text(o.extends, 120)! } : {}), ...(star !== undefined ? { star } : {}), ...(responders !== undefined ? { responders } : {}), ...(exception !== undefined ? { exception } : {}) }
}

function handOf(v: unknown): HandLine | undefined {
  const o = obj(v)
  const layer = obj(o?.layer)
  if (!o || !layer) return undefined
  const id = text(o.id, ID_MAX), target = text(o.target), name = text(layer.name, 120), verdict = verdictOf(o.verdict), effect = text(o.effect, 400)
  if (id === undefined || target === undefined || name === undefined || verdict === undefined || effect === undefined || typeof o.understood !== "boolean") return undefined
  const conditional = conditionOf(o)
  if (conditional === null) return undefined
  return { id, layer: name, target, understood: o.understood, verdict, legacy: o.legacy === true, effect, ...conditional }
}

function provenanceOf(v: unknown): Provenance | undefined {
  const o = obj(v)
  if (!o) return undefined
  if (o.state === "absent") return { state: "absent" }
  if (o.state === "corrupt") return { state: "corrupt", reason: text(o.reason, 300) ?? "no reason given" }
  if (o.state === "sealed") {
    const author = text(o.author, 120), channel = text(o.channel, 80), sealedAt = text(o.sealedAt, 60)
    return author !== undefined && channel !== undefined && sealedAt !== undefined ? { state: "sealed", author, channel, sealedAt } : undefined
  }
  return undefined
}

function reportsOf(v: unknown): string[] | undefined {
  if (v === undefined) return []
  if (!Array.isArray(v)) return undefined
  const out = v.map(r => text(obj(r)?.message, 500))
  return out.every(m => m !== undefined) ? (out as string[]) : undefined
}

function handWrittenOf(v: unknown): HandWritten | undefined {
  const o = obj(v)
  if (!o) return undefined
  if (o.state === "none") return { state: "none" }
  if (o.state === "unreadable") return { state: "unreadable", reason: text(o.reason, 300) ?? "no reason given" }
  if (o.state === "rules" && Array.isArray(o.rules)) {
    const rows = o.rules.map(handOf)
    return { state: "rules", rules: rows.filter((r): r is HandLine => r !== undefined), unreadable: rows.filter(r => r === undefined).length }
  }
  return undefined
}

export function readRules(body: unknown): RulesPage | undefined {
  const o = obj(body)
  const state = obj(o?.state)
  if (!o || !state || !Array.isArray(o.rules) || !Array.isArray(o.layers)) return undefined
  const provenance = provenanceOf(o.provenance), hand = handWrittenOf(o.handWritten), reports = reportsOf(o.reports), words = strings(state.words)
  if (!provenance || !hand || !reports || !words) return undefined
  if (state.configuration !== "readable" && state.configuration !== "unreadable") return undefined
  const rules = o.rules.map(ruleOf)
  const layers = o.layers.map(layerOf)
  return {
    provenance, hand, reports, words,
    rules: rules.filter((r): r is RuleLine => r !== undefined), unreadableRules: rules.filter(r => r === undefined).length,
    layers: layers.filter((l): l is LayerLine => l !== undefined), unreadableLayers: layers.filter(l => l === undefined).length,
    configurationReadable: state.configuration === "readable", sealMissing: state.sealMissing === true,
  }
}

export type PreviewDecision =
  | { kind: "pass"; ruleIds: string[]; notice?: true }
  | { kind: "refuse"; code: string; rule?: string; final: boolean; exception: "none" | string[] }
  | { kind: "ask"; responders: string[]; fromDefaults: boolean; reason: string; rule?: string }
  | { kind: "path" }

export interface PreviewPage {
  agent: string
  target: string
  decision: PreviewDecision
  /** What the preview takes for granted, and what it cannot judge. Always present: a body without them is not read. */
  assumed: string[]
  notForeseen: string[]
  noOwnRule: boolean | "unknown"
  note?: string
  reports: string[]
  /** The daemon's notes on the target and the category given. */
  notes: string[]
}

function decisionOf(v: unknown): PreviewDecision | undefined {
  const o = obj(v)
  if (!o) return undefined
  if (o.kind === "path") return { kind: "path" }
  if (o.kind === "pass") {
    const ids = strings(o.ruleIds, ID_MAX)
    return ids ? { kind: "pass", ruleIds: ids, ...(o.notice === true ? { notice: true as const } : {}) } : undefined
  }
  if (o.kind === "refuse") {
    const code = text(o.code, 80)
    const exception = o.exception === "none" ? "none" : strings(o.exception, 120)
    if (code === undefined || exception === undefined || typeof o.final !== "boolean") return undefined
    return { kind: "refuse", code, final: o.final, exception, ...(text(o.rule, ID_MAX) !== undefined ? { rule: text(o.rule, ID_MAX)! } : {}) }
  }
  if (o.kind === "ask") {
    const responders = strings(o.responders, 120)
    if (!responders || typeof o.fromDefaults !== "boolean") return undefined
    return { kind: "ask", responders, fromDefaults: o.fromDefaults, reason: text(o.reason, 400) ?? "", ...(text(o.rule, ID_MAX) !== undefined ? { rule: text(o.rule, ID_MAX)! } : {}) }
  }
  return undefined
}

export function readPreview(body: unknown): PreviewPage | undefined {
  const o = obj(body)
  const p = obj(o?.preview)
  if (!o || !p) return undefined
  const decision = decisionOf(p.decision), assumed = strings(p.assumed, 600), notForeseen = strings(p.notForeseen, 600), reports = reportsOf(p.reports)
  const agent = text(p.agent, AGENT_MAX), target = text(o.target, TARGET_MAX)
  if (!decision || !assumed || !notForeseen || !reports || agent === undefined || target === undefined || assumed.length === 0 || notForeseen.length === 0) return undefined
  const noOwnRule = p.noOwnRule === "unknown" ? "unknown" : typeof p.noOwnRule === "boolean" ? p.noOwnRule : undefined
  if (noOwnRule === undefined) return undefined
  const notes = ["createdToolNote", "answerToolNote", "categoryNote"].flatMap(k => (text(o[k], 600) !== undefined ? [text(o[k], 600)!] : []))
  return { agent, target, decision, assumed, notForeseen, noOwnRule, reports, notes, ...(text(p.note, 400) !== undefined ? { note: text(p.note, 400)! } : {}) }
}
