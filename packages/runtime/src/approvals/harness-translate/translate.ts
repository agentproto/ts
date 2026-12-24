/**
 * The pure translator: the rules as the daemon computes them for ONE agent and ONE harness (`resolvePolicy`, never the raw rules)
 * become the lines the harness applies by itself, plus what stays with the daemon. A line is written only when the harness
 * applying it alone gives exactly what the daemon would answer: a native `allow` never accepts more than the rule (the call would
 * never reach the daemon), a native `deny` never covers a call the rules let through (Claude Code's `deny` always wins, and a tool
 * family is covered as a whole). Anything the harness cannot apply that way is an `ask` of the named tool, or of every tool: it may
 * cover more, and the question goes to the daemon, which decides. What no line can reach says so (`onlyIfAsked`).
 * Whether the session must send its requests to the daemon (`retainByRules`) follows from what the daemon would ask or refuse and
 * the lines do not apply entirely by themselves.
 */

import { agentLayerKey, layerChain, resolvePolicy } from "../rules/index.js"
import type { Layer, ParsedPattern, ParsedRules, PolicyCall, PolicyResolution, Rule, Verdict } from "../rules/types.js"
import { ASK_EVERY_TOOL, coveredByAllow, coveredByDeny, renderClaudeLine } from "./claude-code.js"
import type { NativeLine, NativeVerdict, Translation, TranslateInput, Untranslatable, UntranslatableReason } from "./types.js"

const VERIFIED = new Set(["claude-code"])
const SAMPLE = "zz_sample_7f3a"

type Kind =
  | { k: "ignore" } | { k: "daemon" } | { k: "unknown" } | { k: "star" } | { k: "every" } | { k: "category" }
  | { k: "tool"; kind: "exact" | "prefix"; name: string }

interface HarnessRule {
  id: string
  text: string
  kind: "exact" | "prefix"
  name: string
  pat: ParsedPattern
  decision: Verdict
  own: boolean
  sample: PolicyCall
}

/** Does the tool matcher `a` include every call of `b`'s tool? */
const covers = (a: HarnessRule, b: HarnessRule): boolean => (a.kind === "prefix" ? b.name.startsWith(a.name) : b.kind === "exact" && b.name === a.name)

export function translateRules(input: TranslateInput): Translation {
  const entries: NativeLine[] = []
  const untranslatable: Untranslatable[] = []
  let severe = false
  const note = (ruleId: string, pattern: string, reason: UntranslatableReason, isSevere: boolean, extra: { onlyIfAsked?: boolean; coveredBy?: string } = {}): void => {
    if (!untranslatable.some(u => u.ruleId === ruleId && u.reason === reason)) {
      untranslatable.push({ ruleId, pattern, reason, onlyIfAsked: extra.onlyIfAsked === true, ...(extra.coveredBy !== undefined ? { coveredBy: extra.coveredBy } : {}) })
    }
    if (isSevere) severe = true
  }
  const finish = (): Translation => {
    // One line per text; the strictest verdict wins (Claude Code reads `deny`, then `ask`, then `allow`).
    const rank: Record<NativeVerdict, number> = { allow: 0, ask: 1, deny: 2 }
    const merged = new Map<string, NativeLine>()
    for (const e of entries) {
      const prior = merged.get(e.text)
      if (prior === undefined || rank[e.verdict] > rank[prior.verdict]) merged.set(e.text, e)
    }
    return {
      entries: [...merged.values()].sort((a, b) => a.tool.localeCompare(b.tool) || (a.spec ?? "").localeCompare(b.spec ?? "") || a.verdict.localeCompare(b.verdict) || a.ruleId.localeCompare(b.ruleId)),
      untranslatable: untranslatable.sort((a, b) => a.ruleId.localeCompare(b.ruleId) || a.reason.localeCompare(b.reason)),
      retainByRules: severe || [...merged.values()].some(e => e.verdict === "ask"),
    }
  }

  const verified = VERIFIED.has(input.harness)
  /** Ask about every tool: the daemon then sees each call, and answers the way it does today for any call no rule names. */
  const askEveryTool = (ruleId: string, pattern: string, reason: UntranslatableReason): void => {
    if (!verified) return note(ruleId, pattern, "harness_form_unverified", true, { onlyIfAsked: true })
    entries.push({ ...ASK_EVERY_TOOL, verdict: "ask", ruleId })
    note(ruleId, pattern, reason, true, { coveredBy: ASK_EVERY_TOOL.text })
  }
  /** Ask about the named tool (wider than a rule on a field, a command or a case it cannot express). Without a spellable name nothing can ask for it. */
  const askTool = (ruleId: string, pattern: string, reason: UntranslatableReason, kind: "exact" | "prefix", name: string): void => {
    const line = verified ? renderClaudeLine(kind, name, undefined, false, "ask") : undefined
    if (line === undefined) return note(ruleId, pattern, verified ? reason : "harness_form_unverified", true, { onlyIfAsked: true })
    entries.push({ ...line, verdict: "ask", ruleId })
    note(ruleId, pattern, reason, true, { coveredBy: line.text })
  }

  const { sealed, unsealed } = input.rules
  // Nothing can be read: the gate asks the owner about everything, and every tool must ask.
  if (sealed.state === "unreadable" || (sealed.state === "absent" && unsealed.state === "unreadable") || input.sealMissing === true) {
    askEveryTool("rules", "*", "unsealed_or_unreadable")
    return finish()
  }
  if (sealed.state === "absent" && unsealed.state === "absent") return finish()

  const hPrefix = `harness:${input.harness}/`
  const ids = [input.agent, ...(input.launchers ?? [])]
  const identified = input.agent.operator !== undefined
  const ownKey = agentLayerKey(input.agent.operator)

  const classify = (p: ParsedPattern): Kind => {
    if (!p.understood) return { k: "unknown" }
    // A lone `*` is the fallback (an unsealed copy never reads it); a prefix that names every tool of the harness is a rule like any other.
    if (p.toolKind === "any") return { k: "star" }
    if (p.toolKind === "category") return { k: "category" }
    const v = p.toolValue
    if (p.toolKind === "exact") {
      if (!v.startsWith("harness:")) return { k: "daemon" }
      return v.startsWith(hPrefix) ? { k: "tool", kind: "exact", name: v.slice(hPrefix.length) } : { k: "ignore" }
    }
    if (v.startsWith(hPrefix)) return v.length === hPrefix.length ? { k: "every" } : { k: "tool", kind: "prefix", name: v.slice(hPrefix.length) }
    if (hPrefix.startsWith(v) && v.startsWith("harness")) return { k: "every" }
    return v.startsWith("harness:") ? { k: "ignore" } : { k: "daemon" }
  }

  /** The layers the agent's answer can come from (its own chain and its launchers'), or every layer when it cannot be named. */
  const layersOf = (rules: ParsedRules): Layer[] => {
    if (!identified) return [...rules.layers.values()]
    const out = new Map<string, Layer>()
    for (const key of [...ids.map(i => agentLayerKey(i.operator)), undefined]) {
      for (const l of layerChain(rules, key !== undefined && rules.layers.has(key) ? key : undefined)) out.set(`${l.kind}:${l.name}`, l)
    }
    return [...out.values()]
  }
  const writtenStars = (rules: ParsedRules): Array<{ id: string; verdict: Verdict }> => {
    const out = new Map<string, Verdict>()
    const chains = identified ? ids.map(i => agentLayerKey(i.operator)).concat([undefined]).map(k => layerChain(rules, k !== undefined && rules.layers.has(k) ? k : undefined)) : [[...rules.layers.values()]]
    for (const chain of chains) {
      const own = identified ? chain.find(l => l.star !== undefined) : undefined
      for (const l of identified ? (own ? [own] : []) : chain) if (l.star !== undefined) out.set(`${l.name}:*`, l.star)
    }
    return [...out].map(([id, verdict]) => ({ id, verdict }))
  }

  const resolve = (call: PolicyCall): PolicyResolution => resolvePolicy({ agent: input.agent, ...(input.launchers ? { launchers: input.launchers } : {}), rules: input.rules, call })
  const verdictOf = (r: PolicyResolution): Verdict => (r.verdict === undefined || r.impliedDefault === true ? "allow" : r.verdict)

  // A sample that no written pattern names, so that a rule is never judged on another rule's call.
  let blob = ""
  for (const state of [sealed, unsealed]) if (state.state === "ok") for (const l of state.rules.layers.values()) for (const r of l.rules) blob += `${r.pattern.text}\n`
  let sample = SAMPLE
  while (blob.includes(sample)) sample += "q"

  const harnessRules: HarnessRule[] = []
  const walk = (rules: Rule[], layer: Layer, copy: "sealed" | "unsealed"): void => {
    for (const r of rules) {
      const id = `${layer.name}:${r.pattern.text}`
      const text = r.pattern.text
      const kind = classify(r.pattern)
      const strict = r.decision !== "allow"
      if (copy === "unsealed") {
        // An unsealed rule only ever makes a call stricter, and only when it names the call.
        if (!strict) continue
        if (kind.k === "tool") askTool(id, text, "unsealed_or_unreadable", kind.kind, kind.name)
        else if (kind.k === "every") askEveryTool(id, text, "unsealed_or_unreadable")
        else if (kind.k === "category") note(id, text, "unsealed_or_unreadable", true, { onlyIfAsked: true })
        continue
      }
      if (!identified) {
        if (kind.k === "tool") { if (strict) askTool(id, text, "agent_not_identified", kind.kind, kind.name); else note(id, text, "agent_not_identified", false) }
        else if (kind.k === "star" || kind.k === "every") { if (strict) askEveryTool(id, text, "agent_not_identified"); else note(id, text, "agent_not_identified", false) }
        else if (kind.k === "category") note(id, text, "agent_not_identified", strict, { onlyIfAsked: strict })
        continue
      }
      switch (kind.k) {
        case "ignore": break
        case "unknown": note(id, text, "pattern_not_understood", false); break
        case "daemon": note(id, text, "daemon_door", false); break
        case "star": case "every": if (strict) askEveryTool(id, text, "star_fallback"); else note(id, text, "star_fallback", false); break
        case "category": note(id, text, "category_pattern", strict, { onlyIfAsked: strict }); break
        case "tool": {
          if (!verified) { note(id, text, "harness_form_unverified", strict, { onlyIfAsked: strict }); break }
          const p = r.pattern
          const target = hPrefix + (kind.kind === "prefix" ? `${kind.name}${sample}` : kind.name)
          const call: PolicyCall = { target, ...(p.glob !== undefined ? { matchString: p.globStar === true ? `${p.glob}${sample}` : p.glob, shell: true as const } : {}) }
          harnessRules.push({ id, text, kind: kind.kind, name: kind.name, pat: p, decision: r.decision, own: `${layer.kind}:${layer.name}` === ownKey, sample: call })
        }
      }
    }
  }
  if (sealed.state === "ok") for (const l of layersOf(sealed.rules)) walk(l.rules, l, "sealed")
  if (unsealed.state === "ok") for (const l of layersOf(unsealed.rules)) walk(l.rules, l, "unsealed")
  // A written `"*"` that asks or refuses is never an allow or a deny line: it is the daemon's fallback for every tool, so every tool asks.
  if (sealed.state === "ok") for (const s of writtenStars(sealed.rules)) { if (s.verdict !== "allow") askEveryTool(s.id, "*", identified ? "star_fallback" : "agent_not_identified"); else note(s.id, "*", identified ? "star_fallback" : "agent_not_identified", false) }
  if (!identified || !verified) return finish()

  const seen = new Set<string>()
  const rulesToDo = harnessRules.filter(r => !seen.has(r.id) && seen.add(r.id)).sort((a, b) => a.id.localeCompare(b.id))
  const answer = new Map<string, PolicyResolution>(rulesToDo.map(r => [r.id, resolve(r.sample)]))
  const hasField = (r: HarnessRule): boolean => r.pat.field !== undefined
  const verdictAt = (r: HarnessRule): Verdict => verdictOf(answer.get(r.id)!)
  const noException = (r: HarnessRule): boolean => answer.get(r.id)!.exception === "none"
  /** A written `allow` that applies: not the path a call follows when nothing names it (a held prompt then waits for the owner, and a native `allow` would take that away). */
  const writtenAllow = (res: PolicyResolution): boolean => res.verdict === "allow" && res.impliedDefault !== true
  const generic = (tool: string): PolicyResolution => resolve({ target: hPrefix + tool })
  const line = (r: HarnessRule, verdict: NativeVerdict): boolean => {
    const rendered = renderClaudeLine(r.kind, r.name, r.pat.glob, r.pat.globStar === true, verdict)
    if (rendered === undefined) return false
    entries.push({ ...rendered, verdict, ruleId: r.id })
    return true
  }

  for (const r of rulesToDo) {
    const strict = r.decision !== "allow"
    if (hasField(r)) { if (strict) askTool(r.id, r.text, "field_pattern", r.kind, r.name); else note(r.id, r.text, "field_pattern", false); continue }
    const v = verdictAt(r)
    // The call the rule is judged on may only follow the path a call takes when nothing names it (a rule of a launcher that ties with it): then it is not known to be overridden.
    const unsure = answer.get(r.id)!.impliedDefault === true
    if (r.decision === "allow") {
      if (r.pat.glob !== undefined) { note(r.id, r.text, "glob_not_expressible", false); continue }
      if (!writtenAllow(answer.get(r.id)!)) { note(r.id, r.text, r.own && input.agent.unproved === true ? "unproved_allow" : "broader_rule_wins", false); continue }
      // Every rule about a call this line would cover must say yes too, or the native `allow` would let it through unasked.
      if (rulesToDo.some(o => o !== r && covers(r, o) && (hasField(o) ? o.decision !== "allow" : !writtenAllow(answer.get(o.id)!)))) { note(r.id, r.text, "broader_rule_wins", false); continue }
      // A name that stands for a family of tools (Read: Grep and Glob; Edit: Write and NotebookEdit) pre-approves them all.
      if (r.kind === "exact" && coveredByAllow(r.name).some(t => !writtenAllow(generic(t)))) { note(r.id, r.text, "tool_family", false); continue }
      if (!line(r, "allow")) note(r.id, r.text, r.kind === "prefix" ? "glob_not_expressible" : "glob_not_expressible", false)
      continue
    }
    // An `ask` or a `deny` that another rule overrides is not this rule's to apply.
    if (!unsure && v !== r.decision) { note(r.id, r.text, "overridden", false); continue }
    if (!unsure && r.decision === "deny" && r.pat.glob === undefined && noException(r)
      && !rulesToDo.some(o => o !== r && covers(r, o) && (hasField(o) ? o.decision !== "deny" : verdictAt(o) !== "deny" || !noException(o)))
      && (r.kind !== "exact" || coveredByDeny(r.name).every(t => { const g = generic(t); return g.verdict === "deny" && g.exception === "none" }))) {
      if (line(r, "deny")) continue
    }
    // `ask`, a `deny` that admits an exception, a `deny` on a command pattern, one a softer rule sits under, or one that would stop a tool of the family the rules let through:
    // an `ask` that goes to the daemon. A command pattern the harness cannot spell is asked at the tool.
    if (!line(r, "ask")) askTool(r.id, r.text, "glob_not_expressible", r.kind, r.name)
  }
  return finish()
}

/** A session that cannot send its requests to the daemon applies no `ask`: they are listed instead. */
export function withoutAsk(t: Translation): Translation {
  const asks = t.entries.filter(e => e.verdict === "ask")
  return {
    entries: t.entries.filter(e => e.verdict !== "ask"),
    untranslatable: [...t.untranslatable, ...asks.map(e => ({ ruleId: e.ruleId, pattern: e.text, reason: "ask_not_applied" as const, onlyIfAsked: true }))],
    retainByRules: t.retainByRules,
  }
}

export interface NativeSettings { deny?: readonly string[]; ask?: readonly string[]; allow?: readonly string[] }

/** The settings with the lines added. Only adds: a line already there is never removed, and an `allow` never overrides an existing `deny` or `ask` of the same tool. */
export function mergeEntries(existing: NativeSettings, t: Translation): { deny: string[]; ask: string[]; allow: string[]; dropped: Untranslatable[] } {
  const out = { deny: [...(existing.deny ?? [])], ask: [...(existing.ask ?? [])], allow: [...(existing.allow ?? [])], dropped: [] as Untranslatable[] }
  const stricter = [...out.deny, ...out.ask]
  const nameOf = (text: string): string => text.split("(")[0]!
  const covered = (tool: string): boolean => stricter.some(s => { const n = nameOf(s); return n === tool || (n.endsWith("*") && tool.startsWith(n.slice(0, -1))) })
  for (const e of t.entries) {
    const list = out[e.verdict]
    if (e.verdict === "allow" && covered(e.tool)) { out.dropped.push({ ruleId: e.ruleId, pattern: e.text, reason: "existing_native_rule_wins", onlyIfAsked: false }); continue }
    if (!list.includes(e.text)) list.push(e.text)
  }
  return out
}
