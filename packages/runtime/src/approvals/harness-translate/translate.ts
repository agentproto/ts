/**
 * The pure translator: the rules as the daemon computes them for ONE agent and ONE harness (`resolvePolicy`, never the raw rules)
 * become the lines the harness applies by itself, plus what stays with the daemon. A line is written only when the harness
 * applying it alone gives exactly what the daemon would answer: a native `allow` never accepts more than the rule (the call would
 * never reach the daemon), a native `deny` never covers a call the rules let through (Claude Code's `deny` always wins), and an
 * `ask` or an uncertain `deny` may cover more, as an `ask` that goes to the daemon. Whether the session must send its requests to
 * the daemon (`retainByRules`) follows from what the daemon would ask or refuse and the lines do not apply entirely by themselves.
 */

import { agentLayerKey, layerChain, resolvePolicy } from "../rules/index.js"
import type { Layer, ParsedPattern, ParsedRules, PolicyCall, PolicyResolution, Rule, Verdict } from "../rules/types.js"
import { renderClaudeLine } from "./claude-code.js"
import type { NativeLine, NativeVerdict, Translation, TranslateInput, Untranslatable, UntranslatableReason } from "./types.js"

const VERIFIED = new Set(["claude-code"])

type Kind =
  | { k: "ignore" } | { k: "daemon" } | { k: "unknown" } | { k: "star" } | { k: "category" }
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
  const note = (ruleId: string, pattern: string, reason: UntranslatableReason, isSevere: boolean): void => {
    if (!untranslatable.some(u => u.ruleId === ruleId && u.reason === reason)) untranslatable.push({ ruleId, pattern, reason })
    if (isSevere) severe = true
  }
  const finish = (): Translation => ({
    entries: entries.sort((a, b) => a.tool.localeCompare(b.tool) || (a.spec ?? "").localeCompare(b.spec ?? "") || a.verdict.localeCompare(b.verdict) || a.ruleId.localeCompare(b.ruleId)),
    untranslatable: untranslatable.sort((a, b) => a.ruleId.localeCompare(b.ruleId) || a.reason.localeCompare(b.reason)),
    retainByRules: severe || entries.some(e => e.verdict === "ask"),
  })

  const { sealed, unsealed } = input.rules
  // Nothing can be read: the gate asks the owner about everything, and no line of ours says otherwise.
  if (sealed.state === "unreadable" || (sealed.state === "absent" && unsealed.state === "unreadable") || input.sealMissing === true) {
    note("rules", "*", "unsealed_or_unreadable", true)
    return finish()
  }
  if (sealed.state === "absent" && unsealed.state === "absent") return finish()

  const hPrefix = `harness:${input.harness}/`
  const verified = VERIFIED.has(input.harness)
  const ids = [input.agent, ...(input.launchers ?? [])]
  const identified = input.agent.operator !== undefined
  const ownKey = agentLayerKey(input.agent.operator)

  const classify = (p: ParsedPattern): Kind => {
    if (!p.understood) return { k: "unknown" }
    if (p.toolKind === "any") return { k: "star" }
    if (p.toolKind === "category") return { k: "category" }
    const v = p.toolValue
    if (p.toolKind === "exact") {
      if (!v.startsWith("harness:")) return { k: "daemon" }
      return v.startsWith(hPrefix) ? { k: "tool", kind: "exact", name: v.slice(hPrefix.length) } : { k: "ignore" }
    }
    if (v.startsWith(hPrefix)) return v.length === hPrefix.length ? { k: "star" } : { k: "tool", kind: "prefix", name: v.slice(hPrefix.length) }
    if (hPrefix.startsWith(v) && v.startsWith("harness")) return { k: "star" }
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

  const harnessRules: HarnessRule[] = []
  const walk = (rules: Rule[], layer: Layer, copy: "sealed" | "unsealed"): void => {
    for (const r of rules) {
      const id = `${layer.name}:${r.pattern.text}`
      const kind = classify(r.pattern)
      const strict = r.decision !== "allow"
      if (copy === "unsealed") {
        // An unsealed rule only ever makes a call stricter, and only when it names the call.
        if (strict && (kind.k === "tool" || kind.k === "category")) note(id, r.pattern.text, "unsealed_or_unreadable", true)
        continue
      }
      if (!identified) {
        if (kind.k === "tool" || kind.k === "star" || kind.k === "category") note(id, r.pattern.text, "agent_not_identified", strict)
        continue
      }
      switch (kind.k) {
        case "ignore": break
        case "unknown": note(id, r.pattern.text, "pattern_not_understood", false); break
        case "daemon": note(id, r.pattern.text, "daemon_door", false); break
        case "star": note(id, r.pattern.text, "star_fallback", strict); break
        case "category": note(id, r.pattern.text, "category_pattern", strict); break
        case "tool": {
          if (!verified) { note(id, r.pattern.text, "harness_form_unverified", strict); break }
          const p = r.pattern
          const target = hPrefix + (kind.kind === "prefix" ? `${kind.name}x` : kind.name)
          const sample: PolicyCall = { target, ...(p.glob !== undefined ? { matchString: p.globStar === true ? `${p.glob}x` : p.glob, shell: true as const } : {}) }
          harnessRules.push({ id, text: p.text, kind: kind.kind, name: kind.name, pat: p, decision: r.decision, own: `${layer.kind}:${layer.name}` === ownKey, sample })
        }
      }
    }
  }
  if (sealed.state === "ok") for (const l of layersOf(sealed.rules)) walk(l.rules, l, "sealed")
  if (unsealed.state === "ok") for (const l of layersOf(unsealed.rules)) walk(l.rules, l, "unsealed")
  // A written `"*"` that asks or refuses is never a line: it is the daemon's fallback for every tool, so the requests must reach it.
  if (sealed.state === "ok") for (const s of writtenStars(sealed.rules)) note(s.id, "*", identified ? "star_fallback" : "agent_not_identified", s.verdict !== "allow")
  if (!identified || !verified) return finish()

  const seen = new Set<string>()
  const rulesToDo = harnessRules.filter(r => !seen.has(r.id) && seen.add(r.id)).sort((a, b) => a.id.localeCompare(b.id))
  const answer = new Map<string, PolicyResolution>(rulesToDo.map(r => [r.id, resolve(r.sample)]))
  const hasField = (r: HarnessRule): boolean => r.pat.field !== undefined
  const verdictAt = (r: HarnessRule): Verdict => verdictOf(answer.get(r.id)!)
  /** A written `allow` that applies: not the path a call follows when nothing names it (a held prompt then waits for the owner, and a native `allow` would take that away). */
  const writtenAllow = (r: HarnessRule): boolean => { const a = answer.get(r.id)!; return a.verdict === "allow" && a.impliedDefault !== true }
  const noException = (r: HarnessRule): boolean => answer.get(r.id)!.exception === "none"
  const line = (r: HarnessRule, verdict: NativeVerdict, asDeny = false): boolean => {
    const rendered = renderClaudeLine(r.kind, r.name, r.pat.glob, r.pat.globStar === true, asDeny ? "deny" : verdict)
    if (rendered === undefined) return false
    entries.push({ ...rendered, verdict, ruleId: r.id })
    return true
  }

  for (const r of rulesToDo) {
    const strict = r.decision !== "allow"
    if (hasField(r)) { note(r.id, r.text, "field_pattern", strict); continue }
    const v = verdictAt(r)
    if (r.decision === "allow") {
      if (r.pat.glob !== undefined || r.kind === "prefix") { note(r.id, r.text, "glob_not_expressible", false); continue }
      if (!writtenAllow(r)) { note(r.id, r.text, r.own && input.agent.unproved === true ? "unproved_allow" : "broader_rule_wins", false); continue }
      // Every rule about a call this line would cover must say yes too, or the native `allow` would let it through unasked.
      if (rulesToDo.some(o => o !== r && covers(r, o) && (hasField(o) ? o.decision !== "allow" : !writtenAllow(o)))) { note(r.id, r.text, "broader_rule_wins", false); continue }
      if (!line(r, "allow")) note(r.id, r.text, "glob_not_expressible", false)
      continue
    }
    // An `ask` or a `deny` that another rule overrides is not this rule's to apply.
    if (v !== r.decision) { note(r.id, r.text, "overridden", false); continue }
    if (r.decision === "deny" && r.pat.glob === undefined && noException(r)
      && !rulesToDo.some(o => o !== r && covers(r, o) && (hasField(o) ? o.decision !== "deny" : verdictAt(o) !== "deny" || !noException(o)))) {
      if (line(r, "deny")) continue
    }
    // `ask`, a `deny` that admits an exception, a `deny` on a command pattern or one a softer rule sits under: an `ask` that goes to the daemon.
    if (!line(r, "ask", true)) note(r.id, r.text, "glob_not_expressible", true)
  }
  const merged = new Map<string, NativeLine>()
  const rank: Record<NativeVerdict, number> = { allow: 0, ask: 1, deny: 2 }
  for (const e of entries) {
    const k = `${e.text}`
    const prior = merged.get(k)
    if (prior === undefined || rank[e.verdict] > rank[prior.verdict]) merged.set(k, e)
  }
  entries.length = 0
  entries.push(...merged.values())
  return finish()
}

/** A session that cannot send its requests to the daemon applies no `ask`: they are listed instead. */
export function withoutAsk(t: Translation): Translation {
  const asks = t.entries.filter(e => e.verdict === "ask")
  return {
    entries: t.entries.filter(e => e.verdict !== "ask"),
    untranslatable: [...t.untranslatable, ...asks.map(e => ({ ruleId: e.ruleId, pattern: e.text, reason: "ask_not_applied" as const }))],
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
    if (e.verdict === "allow" && covered(e.tool)) { out.dropped.push({ ruleId: e.ruleId, pattern: e.text, reason: "existing_native_rule_wins" }); continue }
    if (!list.includes(e.text)) list.push(e.text)
  }
  return out
}
