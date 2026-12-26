/**
 * Reading an `approvals.rules` block (AIP-7 §Rules, §Responders, §Joint
 * approvals). A block that cannot be read in full is `unreadable`: it never
 * resolves looser than `ask` with the owner as responder. Nothing here
 * touches the disk.
 *
 *   { defaults?, groups?: { <name>: layer }, agents?: { <key>: layer } }
 *   layer = { extends?, "*"?, approver?, exception?, rules?: { <pattern>: rule } }
 *   value = rule | [entry, ...]                     (at most one entry without `when`)
 *   rule  = verdict | { decision, approver?, exception?, timeoutMs? }
 *   entry = verdict | { decision, approver?, exception?, timeoutMs?, when? }
 *
 * Rejected alone (`Rule.rejected`, `ParsedRules.rejected`), as AIP-7 "A rule that cannot be read" lists them:
 * an unknown fact, a malformed `when`, a `when` outside a list, a verdict or field the host does not know, two
 * rules without `when` in one list. Every other fault (a responder, an exception, a timeout, an empty list, a
 * pattern, a layer) makes the whole block unreadable.
 */

import { canonicalOperatorRef } from "../../sessions/operator.js"
import { MalformedCondition, parseCondition } from "./conditions.js"
import { parsePattern } from "./pattern.js"
import { VERDICT_RANK } from "./types.js"
import type { ExceptionSpec, Layer, ParsedPattern, ParsedRules, ResponderStep, Rule, RulesState, Verdict } from "./types.js"

/** `extends` goes at most this deep, the implicit `defaults` link included. */
export const MAX_EXTENDS_DEPTH = 5

const VERDICTS: readonly string[] = Object.keys(VERDICT_RANK)
const OPERATOR_REF = /^operator:\/\/[A-Za-z][A-Za-z0-9._@/-]*$/

class Unreadable extends Error {}
/** A fault that rejects one rule and leaves the rest of the block in force. */
class Rejected extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function verdictOf(value: unknown, where: string): Verdict {
  if (typeof value !== "string" || !VERDICTS.includes(value)) throw new Unreadable(`${where}: not a verdict`)
  return value as Verdict
}

/** A verdict written as a word the host does not know rejects the rule; anything that is no word at all is unreadable. */
function ruleVerdictOf(value: unknown, where: string): Verdict {
  if (typeof value === "string" && !VERDICTS.includes(value)) throw new Rejected(`${where}: unknown verdict "${value}"`)
  return verdictOf(value, where)
}

function timeoutOf(value: unknown, where: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Unreadable(`${where}: timeoutMs must be a positive integer`)
  }
  return value
}

/** A single responder name. The legacy `human`, `agent` read as `owner`, `delegate`. */
function singleWho(value: unknown, where: string, inGroup: boolean): string[] {
  if (typeof value !== "string") throw new Unreadable(`${where}: a responder is a string`)
  if (value === "owner" || value === "supervisor" || OPERATOR_REF.test(value)) return [value]
  if (inGroup) throw new Unreadable(`${where}: "${value}" cannot be a member of a group`)
  if (value === "delegate" || value === "agent") return ["delegate"]
  if (value === "human") return ["owner"]
  if (value === "any") return ["delegate", "owner"]
  throw new Unreadable(`${where}: unknown responder "${value}"`)
}

function stepsOf(value: unknown, where: string): ResponderStep[] {
  const list = Array.isArray(value) ? value : [value]
  if (list.length === 0) throw new Unreadable(`${where}: empty responder list`)
  const steps: ResponderStep[] = []
  for (const entry of list) {
    if (isRecord(entry) && "all" in entry) {
      const keys = Object.keys(entry).filter(k => k !== "all" && k !== "timeoutMs")
      if (keys.length > 0) throw new Unreadable(`${where}: unknown group field "${keys[0]}"`)
      if (!Array.isArray(entry.all) || entry.all.length === 0) throw new Unreadable(`${where}: a group needs members`)
      const members = entry.all.flatMap((m, i) => {
        if (isRecord(m)) throw new Unreadable(`${where}: a group cannot contain a group`)
        return singleWho(m, `${where}.all[${i}]`, true)
      })
      steps.push({ all: members, ...(entry.timeoutMs !== undefined ? { timeoutMs: timeoutOf(entry.timeoutMs, where) } : {}) })
    } else if (isRecord(entry)) {
      const keys = Object.keys(entry).filter(k => k !== "who" && k !== "timeoutMs")
      if (keys.length > 0) throw new Unreadable(`${where}: unknown responder field "${keys[0]}"`)
      const who = singleWho(entry.who, where, false)
      for (const w of who) steps.push({ who: w, ...(entry.timeoutMs !== undefined ? { timeoutMs: timeoutOf(entry.timeoutMs, where) } : {}) })
    } else {
      for (const w of singleWho(entry, where, false)) steps.push({ who: w })
    }
  }
  return steps
}

function exceptionOf(value: unknown, where: string): ExceptionSpec {
  return value === "none" ? "none" : stepsOf(value, where)
}

function entryOf(pattern: ParsedPattern, raw: unknown, where: string, inList: boolean): Rule {
  if (typeof raw === "string") return { pattern, decision: ruleVerdictOf(raw, where), ...(inList ? { listed: true as const } : {}) }
  if (!isRecord(raw)) throw new Unreadable(`${where}: a rule is a verdict or an object`)
  const unknown = Object.keys(raw).find(k => !["decision", "approver", "exception", "timeoutMs", "when"].includes(k))
  if (unknown !== undefined) throw new Rejected(`${where}: unknown rule field "${unknown}"`)
  if (Object.hasOwn(raw, "when") && !inList) throw new Rejected(`${where}: a rule with \`when\` is written in a list`)
  return {
    pattern,
    decision: ruleVerdictOf(raw.decision, where),
    ...(inList ? { listed: true as const } : {}),
    ...(Object.hasOwn(raw, "when") ? { when: parseCondition(raw.when) } : {}),
    ...(raw.approver !== undefined ? { approver: stepsOf(raw.approver, `${where}.approver`) } : {}),
    ...(raw.exception !== undefined ? { exception: exceptionOf(raw.exception, `${where}.exception`) } : {}),
    ...(raw.timeoutMs !== undefined ? { timeoutMs: timeoutOf(raw.timeoutMs, where) } : {}),
  }
}

function rejectedRule(pattern: ParsedPattern, raw: unknown, reason: string, inList: boolean): Rule {
  const deny = raw === "deny" || (isRecord(raw) && raw.decision === "deny")
  return {
    pattern,
    decision: deny ? "deny" : "ask",
    rejected: reason,
    ...(inList ? { listed: true as const } : {}),
    ...(deny && isRecord(raw) && raw.exception === "none" ? { exception: "none" as const } : {}),
  }
}

/** The rules written under one pattern. */
function rulesOf(patternText: string, value: unknown, where: string): Rule[] {
  let pattern: ParsedPattern
  try {
    pattern = parsePattern(patternText)
  } catch (err) {
    throw new Unreadable(`${where}: ${err instanceof Error ? err.message : String(err)}`)
  }
  const read = (raw: unknown, at: string, inList: boolean): Rule => {
    try {
      return entryOf(pattern, raw, at, inList)
    } catch (err) {
      if (err instanceof Rejected) return rejectedRule(pattern, raw, err.message, inList)
      if (err instanceof MalformedCondition) return rejectedRule(pattern, raw, `${at}.when: ${err.message}`, inList)
      throw err
    }
  }
  if (!Array.isArray(value)) return [read(value, where, false)]
  if (value.length === 0) throw new Unreadable(`${where}: an empty list`)
  const rules = value.map((raw, i) => read(raw, `${where}[${i}]`, true))
  const unconditional = (raw: unknown): boolean => !isRecord(raw) || !Object.hasOwn(raw, "when")
  if (value.filter(unconditional).length < 2) return rules
  return rules.map((rule, i) => (unconditional(value[i]) ? rejectedRule(pattern, value[i], `${where}: two rules without \`when\``, true) : rule))
}

function layerOf(name: string, kind: Layer["kind"], raw: unknown, where: string): Layer & { extendsRaw?: string } {
  if (!isRecord(raw)) throw new Unreadable(`${where}: a layer is an object`)
  const unknown = Object.keys(raw).find(k => !["extends", "*", "approver", "exception", "rules"].includes(k))
  if (unknown !== undefined) throw new Unreadable(`${where}: unknown layer field "${unknown}"`)
  if (kind === "defaults" && raw.extends !== undefined) throw new Unreadable(`${where}: defaults extends nothing`)
  if (raw.extends !== undefined && (typeof raw.extends !== "string" || raw.extends === "")) {
    throw new Unreadable(`${where}: extends names one layer`)
  }
  const rules: Rule[] = []
  if (raw.rules !== undefined) {
    if (!isRecord(raw.rules)) throw new Unreadable(`${where}.rules: an object of pattern to rule`)
    for (const [patternText, value] of Object.entries(raw.rules)) {
      rules.push(...rulesOf(patternText, value, `${where}.rules[${patternText}]`))
    }
  }
  return {
    name,
    kind,
    rules,
    ...(raw["*"] !== undefined ? { star: verdictOf(raw["*"], `${where}["*"]`) } : {}),
    ...(raw.approver !== undefined ? { approver: stepsOf(raw.approver, `${where}.approver`) } : {}),
    ...(raw.exception !== undefined ? { exception: exceptionOf(raw.exception, `${where}.exception`) } : {}),
    ...(typeof raw.extends === "string" ? { extendsRaw: raw.extends } : {}),
  }
}

/** The internal key of a layer name that `extends` or a lookup gives. */
function layerKey(kind: Layer["kind"], name: string): string {
  return kind === "defaults" ? "defaults" : `${kind}:${name}`
}

export function parseRulesBlock(raw: unknown): RulesState {
  if (raw === undefined) return { state: "absent" }
  try {
    if (!isRecord(raw)) throw new Unreadable("approvals.rules must be an object")
    const unknown = Object.keys(raw).find(k => !["defaults", "groups", "agents"].includes(k))
    if (unknown !== undefined) throw new Unreadable(`approvals.rules: unknown field "${unknown}"`)
    const pending: Array<Layer & { extendsRaw?: string }> = []
    pending.push(layerOf("defaults", "defaults", raw.defaults ?? {}, "defaults"))
    for (const [field, kind] of [["groups", "group"], ["agents", "agent"]] as const) {
      const block = raw[field]
      if (block === undefined) continue
      if (!isRecord(block)) throw new Unreadable(`approvals.rules.${field}: an object of layers`)
      for (const [name, value] of Object.entries(block)) {
        if (name === "") throw new Unreadable(`approvals.rules.${field}: empty layer name`)
        // An agent key is the operator reference without its scheme (`drafter` for `operator://drafter`):
        // any other spelling would never match anyone, and a `deny` written there would silently do nothing.
        if (kind === "agent" && canonicalOperatorRef(`operator:${name}`) !== `operator:${name}`) {
          throw new Unreadable(`approvals.rules.agents: "${name}" is not an agent key (the operator reference without its scheme, e.g. "drafter")`)
        }
        pending.push(layerOf(name, kind, value, `${field}.${name}`))
      }
    }
    const layers = new Map<string, Layer>()
    for (const layer of pending) layers.set(layerKey(layer.kind, layer.name), layer)
    for (const layer of pending) {
      const target = layer.extendsRaw
      delete layer.extendsRaw
      if (layer.kind === "defaults") continue
      if (target === undefined) continue
      let key: string | undefined
      if (target === "defaults") key = "defaults"
      else if (target.startsWith("group:") || target.startsWith("agent:")) key = layers.has(target) ? target : undefined
      else key = layers.has(`group:${target}`) ? `group:${target}` : layers.has(`agent:${target}`) ? `agent:${target}` : undefined
      if (key === undefined) throw new Unreadable(`${layer.name}: extends "${target}", which is not a layer`)
      layer.extends = key
    }
    // Depth and cycles: walk each chain; the implicit `defaults` link counts.
    for (const layer of layers.values()) {
      const seen = new Set<string>([layerKey(layer.kind, layer.name)])
      let hops = 0
      let current: Layer | undefined = layer
      while (current !== undefined && current.kind !== "defaults") {
        const nextKey: string = current.extends ?? "defaults"
        hops += 1
        if (hops > MAX_EXTENDS_DEPTH) throw new Unreadable(`${layer.name}: extends goes deeper than ${MAX_EXTENDS_DEPTH}`)
        if (seen.has(nextKey)) throw new Unreadable(`${layer.name}: extends makes a cycle`)
        seen.add(nextKey)
        current = layers.get(nextKey)
      }
    }
    const notify = [...layers.values()].some(l => l.star === "notify" || l.rules.some(r => r.rejected === undefined && r.decision === "notify"))
    const rejected = [...layers.values()].flatMap(l => l.rules.flatMap(r => (r.rejected !== undefined ? [r.rejected] : [])))
    return { state: "ok", rules: { layers, notify, rejected } satisfies ParsedRules }
  } catch (err) {
    if (err instanceof Unreadable) return { state: "unreadable", reason: err.message }
    throw err
  }
}

/** Layers from the nearest (`startKey`, or `defaults` when absent) to the farthest (`defaults`). */
export function layerChain(rules: ParsedRules, startKey: string | undefined): Layer[] {
  const chain: Layer[] = []
  let key: string | undefined = startKey !== undefined && rules.layers.has(startKey) ? startKey : "defaults"
  const seen = new Set<string>()
  while (key !== undefined && !seen.has(key)) {
    seen.add(key)
    const layer = rules.layers.get(key)
    if (layer === undefined) break
    chain.push(layer)
    key = layer.kind === "defaults" ? undefined : (layer.extends ?? "defaults")
  }
  return chain
}

/** The key of the layer an attested operator reference names: `operator:<slug>[@ws]` gives `agent:<slug>[@ws]`, the AIP-9 reference without its scheme. */
export function agentLayerKey(operator: string | undefined): string | undefined {
  if (operator === undefined || !operator.startsWith("operator:")) return undefined
  return `agent:${operator.slice("operator:".length)}`
}
