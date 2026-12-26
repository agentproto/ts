/**
 * A gesture of the operator on the rules, and the block it makes: "always allow", "always refuse", "hand it to ..." or "remove this rule".
 *
 * The page sends a GESTURE (a layer, a target, a verdict, who answers; or the removal of a named rule), never a block of rules. The daemon builds
 * the block from the sealed one, and refuses whatever `parseRulesBlock` would not read: the block that comes out is read by the same reader the
 * gate uses. Nothing here touches the disk or the network.
 */

import { parseRulesBlock } from "../rules/parse.js"
import { hashRulesBlock } from "../rules/seal.js"
import { operatorOfAgentName } from "../rules/view.js"
import { VERDICT_RANK, type Verdict } from "../rules/types.js"

/** `block` is counted in bytes of the JSON text (UTF-8), `pattern`, `name` and `responder` in characters. */
export const GESTURE_LIMITS = { pattern: 200, name: 120, responders: 8, responder: 200, block: 262_144 } as const

export type GestureLayer = { kind: "defaults" } | { kind: "group" | "agent"; name: string }

/** Which agent and which tool the before/after is asked for. Both are derived from the gesture when it names them. */
export interface GesturePreview { agent?: string; target?: string }

export type Gesture =
  | { kind: "set"; layer: GestureLayer; target: string; verdict: Verdict; responders?: string[]; exception?: string[] | "none"; preview?: GesturePreview }
  | { kind: "remove"; layer: GestureLayer; target: string; preview?: GesturePreview }

export type GestureRefusal = { ok: false; code: "invalid_gesture" | "no_such_rule" | "invalid_rule" | "block_too_large"; message: string }
export type GestureParse = { ok: true; gesture: Gesture } | GestureRefusal

const refuse = (code: GestureRefusal["code"], message: string): GestureRefusal => ({ ok: false, code, message })
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const VERDICTS: readonly string[] = Object.keys(VERDICT_RANK)
/** Names that would reach the prototype of a plain object. */
const RESERVED = new Set(["__proto__"])

function textOf(value: unknown, max: number, what: string): string | GestureRefusal {
  if (typeof value !== "string" || value.trim() === "") return refuse("invalid_gesture", `${what} is a non-empty text`)
  if (value.length > max) return refuse("invalid_gesture", `${what} is at most ${max} characters`)
  return value
}

function unknownField(raw: Record<string, unknown>, allowed: readonly string[]): string | undefined {
  return Object.keys(raw).find(k => !allowed.includes(k))
}

function layerOf(raw: unknown): GestureLayer | GestureRefusal {
  if (!isRecord(raw)) return refuse("invalid_gesture", "`layer` is an object")
  const extra = unknownField(raw, ["kind", "name"])
  if (extra !== undefined) return refuse("invalid_gesture", `\`layer\` has no field "${extra}"`)
  if (raw.kind === "defaults") return raw.name === undefined ? { kind: "defaults" } : refuse("invalid_gesture", "the defaults layer has no name")
  if (raw.kind !== "group" && raw.kind !== "agent") return refuse("invalid_gesture", "`layer.kind` is `defaults`, `group` or `agent`")
  const name = textOf(raw.name, GESTURE_LIMITS.name, "`layer.name`")
  if (typeof name !== "string") return name
  if (RESERVED.has(name)) return refuse("invalid_gesture", "this layer name is not allowed")
  return { kind: raw.kind, name }
}

function listOf(value: unknown, what: string): string[] | GestureRefusal {
  if (!Array.isArray(value) || value.length === 0 || value.length > GESTURE_LIMITS.responders) return refuse("invalid_gesture", `${what} is a list of 1 to ${GESTURE_LIMITS.responders} names`)
  const out: string[] = []
  for (const entry of value) {
    const one = textOf(entry, GESTURE_LIMITS.responder, `${what} entry`)
    if (typeof one !== "string") return one
    out.push(one)
  }
  return out
}

function previewOf(raw: unknown): GesturePreview | GestureRefusal {
  if (!isRecord(raw)) return refuse("invalid_gesture", "`preview` is an object")
  const extra = unknownField(raw, ["agent", "target"])
  if (extra !== undefined) return refuse("invalid_gesture", `\`preview\` has no field "${extra}"`)
  const out: GesturePreview = {}
  for (const key of ["agent", "target"] as const) {
    if (raw[key] === undefined) continue
    const v = textOf(raw[key], key === "agent" ? GESTURE_LIMITS.name : GESTURE_LIMITS.pattern, `\`preview.${key}\``)
    if (typeof v !== "string") return v
    out[key] = v
  }
  if (out.agent !== undefined && operatorOfAgentName(out.agent) === undefined) return refuse("invalid_gesture", `"${out.agent}" does not name an agent`)
  return out
}

/** Reads what the page sent. Anything not named here is refused, never ignored. */
export function parseGesture(raw: unknown): GestureParse {
  if (!isRecord(raw)) return refuse("invalid_gesture", "a gesture is an object")
  const kind = raw.kind
  if (kind !== "set" && kind !== "remove") return refuse("invalid_gesture", "`kind` is `set` or `remove`")
  const extra = unknownField(raw, kind === "set" ? ["kind", "layer", "target", "verdict", "responders", "exception", "preview"] : ["kind", "layer", "target", "preview"])
  if (extra !== undefined) return refuse("invalid_gesture", `a \`${kind}\` gesture has no field "${extra}"`)
  const layer = layerOf(raw.layer)
  if ("ok" in layer) return layer
  const target = textOf(raw.target, GESTURE_LIMITS.pattern, "`target`")
  if (typeof target !== "string") return target
  let preview: GesturePreview | undefined
  if (raw.preview !== undefined) {
    const p = previewOf(raw.preview)
    if ("ok" in p) return p
    preview = p
  }
  const common = { layer, target, ...(preview !== undefined ? { preview } : {}) }
  if (kind === "remove") return { ok: true, gesture: { kind: "remove", ...common } }
  if (typeof raw.verdict !== "string" || !VERDICTS.includes(raw.verdict)) return refuse("invalid_gesture", "`verdict` is `allow`, `notify`, `ask` or `deny`")
  const verdict = raw.verdict as Verdict
  let responders: string[] | undefined
  if (raw.responders !== undefined) {
    // Who answers is written on a rule that asks: on an `allow` nobody is asked, on a `deny` the exception says who may admit a call.
    if (verdict !== "ask") return refuse("invalid_gesture", "`responders` go with a verdict of `ask`")
    const list = listOf(raw.responders, "`responders`")
    if (!Array.isArray(list)) return list
    responders = list
  }
  let exception: string[] | "none" | undefined
  if (raw.exception !== undefined) {
    if (verdict !== "deny") return refuse("invalid_gesture", "`exception` goes with a verdict of `deny`")
    if (raw.exception === "none") exception = "none"
    else {
      const list = listOf(raw.exception, "`exception`")
      if (!Array.isArray(list)) return list
      exception = list
    }
  }
  return { ok: true, gesture: { kind: "set", ...common, verdict, ...(responders !== undefined ? { responders } : {}), ...(exception !== undefined ? { exception } : {}) } }
}

/** An own property, whatever the key (a key such as `__proto__` is data here, never the prototype). */
function put(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
}
const own = (target: Record<string, unknown>, key: string): unknown => (Object.hasOwn(target, key) ? target[key] : undefined)

/** The record `block[section][name]` (or `block.defaults`), created empty when `create` and not there. Undefined: not there, or not an object. */
function layerRecord(block: Record<string, unknown>, layer: GestureLayer, create: boolean): Record<string, unknown> | undefined {
  let holder = block
  let key: string
  if (layer.kind === "defaults") key = "defaults"
  else {
    const section = layer.kind === "group" ? "groups" : "agents"
    let sections = own(block, section)
    if (sections === undefined && create) { sections = {}; put(block, section, sections) }
    if (!isRecord(sections)) return undefined
    holder = sections
    key = layer.name
  }
  let found = own(holder, key)
  if (found === undefined && create) { found = {}; put(holder, key, found) }
  return isRecord(found) ? found : undefined
}

/** One rule, written as a bare verdict when that says all of it. */
function ruleValue(g: Extract<Gesture, { kind: "set" }>): unknown {
  if (g.responders === undefined && g.exception === undefined) return g.verdict
  return { decision: g.verdict, ...(g.responders !== undefined ? { approver: g.responders } : {}), ...(g.exception !== undefined ? { exception: g.exception } : {}) }
}

/** The agent a gesture is about, as an operator reference, when its layer names one. */
export const agentOfLayer = (layer: GestureLayer): string | undefined => (layer.kind === "agent" ? operatorOfAgentName(layer.name) : undefined)

/**
 * The block that results from `gesture` applied to `base` (the sealed block, `{}` when nothing is sealed). `base` is never changed.
 * A `set` replaces the whole rule written at that place (its other fields are not carried over: the difference shows them).
 */
export function applyGesture(base: unknown, gesture: Gesture): { ok: true; block: Record<string, unknown> } | GestureRefusal {
  if (!isRecord(base)) return refuse("invalid_rule", "the sealed rules are not an object")
  // JSON.parse defines `__proto__` as data, so the copy keeps what the original holds and nothing reaches a prototype.
  const block = JSON.parse(JSON.stringify(base)) as Record<string, unknown>
  const layer = layerRecord(block, gesture.layer, gesture.kind === "set")
  if (layer === undefined) return gesture.kind === "set" ? refuse("invalid_rule", "that layer is not an object in the sealed rules") : refuse("no_such_rule", "no such rule: its layer is not there")
  let rules = own(layer, "rules")
  // A gesture writes one rule at a place: it would drop the other entries and their conditions.
  if (isRecord(rules) && Array.isArray(own(rules, gesture.target))) return refuse("invalid_rule", "this pattern holds a list of rules: it is not changed from here, propose the whole block instead")
  if (gesture.kind === "remove") {
    if (!isRecord(rules) || !Object.hasOwn(rules, gesture.target)) return refuse("no_such_rule", "no such rule at that place")
    const kept = Object.entries(rules).filter(([k]) => k !== gesture.target)
    put(layer, "rules", Object.fromEntries(kept))
  } else {
    if (rules === undefined) { rules = {}; put(layer, "rules", rules) }
    if (!isRecord(rules)) return refuse("invalid_rule", "`rules` of that layer is not an object in the sealed rules")
    put(rules, gesture.target, ruleValue(gesture))
  }
  const read = parseRulesBlock(block)
  if (read.state === "unreadable") return refuse("invalid_rule", read.reason)
  if (read.state === "ok" && read.rules.rejected.length > 0) return refuse("invalid_rule", read.rules.rejected.join("; "))
  if (Buffer.byteLength(JSON.stringify(block), "utf8") > GESTURE_LIMITS.block) return refuse("block_too_large", "the rules would be too large")
  return { ok: true, block }
}

/**
 * A rule written as an object with a verdict and nothing else says what the bare verdict says. Only for comparing: the rules of a block are never rewritten.
 * A rule with any other field (responders, exception, timeout) is not reduced, and stays a different rule.
 */
const bare = (rule: unknown): unknown =>
  isRecord(rule) && Object.keys(rule).length === 1 && typeof rule.decision === "string" ? rule.decision : rule

const compared = (block: unknown): unknown => {
  if (!isRecord(block)) return block
  const layer = (l: unknown): unknown => {
    if (!isRecord(l) || !isRecord(l.rules)) return l
    return { ...l, rules: Object.fromEntries(Object.entries(l.rules).map(([k, v]) => [k, bare(v)])) }
  }
  const out: Record<string, unknown> = { ...block }
  if (block.defaults !== undefined) out.defaults = layer(block.defaults)
  for (const section of ["groups", "agents"] as const) {
    const layers = block[section]
    if (isRecord(layers)) out[section] = Object.fromEntries(Object.entries(layers).map(([k, v]) => [k, layer(v)]))
  }
  return out
}

/** Do two blocks say the same, once a rule written `{ "decision": v }` is read as `v`? (The comparison behind `no_change`; neither block is changed.) */
export const sameRules = (a: unknown, b: unknown): boolean => hashRulesBlock(compared(a)) === hashRulesBlock(compared(b))
