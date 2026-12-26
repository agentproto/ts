/**
 * The pure translator: the rules written for ONE agent and ONE harness become the `ask` lines the harness applies by itself, plus what
 * stays with the daemon. Only `ask` lines are written, never an `allow` or a `deny`.
 *
 * Principle: when in doubt, a written `ask` or `deny` is never dropped. An `ask` that is too wide costs one question to the daemon, which
 * decides; a native `allow` or `deny` that is too wide would contradict the rules without the daemon seeing it. So every `ask` or `deny`
 * rule of a layer that can apply to the agent or to a launcher gives its own line, or an `ask` of its tool, or an `ask` of every tool when
 * it cannot be spelled; no engine answer is needed to decide that. A lone `allow` gives nothing. A sealed `notify` asks too: the daemon has to see
 * the call to write its notice, and it answers yes. An unsealed `notify` is ignored. What no line can reach says so (`onlyIfAsked`).
 * `retainByRules` follows: any line, or any rule no line can reach, means the session must send its requests to the daemon.
 */

import { letsThrough } from "../rules/types.js"
import { agentLayerKey, layerChain } from "../rules/index.js"
import type { Layer, ParsedPattern, ParsedRules, Rule } from "../rules/types.js"
import { ASK_EVERY_TOOL, renderClaudeAsk } from "./claude-code.js"
import { OPENCODE_ASK_EVERY_TOOL, renderOpencodeAsk } from "./opencode.js"
import type { NativeLine, Translation, TranslateInput, Untranslatable, UntranslatableReason } from "./types.js"

const VERIFIED = new Set(["claude-code", "opencode"])

type Kind =
  | { k: "ignore" } | { k: "daemon" } | { k: "unknown" } | { k: "star" } | { k: "every" } | { k: "category" }
  | { k: "tool"; kind: "exact" | "prefix"; name: string }

export function translateRules(input: TranslateInput): Translation {
  const entries: NativeLine[] = []
  const untranslatable: Untranslatable[] = []
  const noted = new Set<string>()
  let severe = false
  /** `key` is internal (it holds the layer kind, so a group and an agent of the same name stay apart); `ruleId` is the shown `<layer>:<pattern>`. */
  const note = (key: string, ruleId: string, pattern: string, reason: UntranslatableReason, isSevere: boolean, extra: { onlyIfAsked?: boolean; coveredBy?: string; from?: NativeLine["from"] } = {}): void => {
    if (!noted.has(`${key}|${reason}`)) {
      noted.add(`${key}|${reason}`)
      untranslatable.push({ ruleId, pattern, reason, onlyIfAsked: extra.onlyIfAsked === true, ...(extra.from === "notify" ? { notify: true as const } : {}), ...(extra.coveredBy !== undefined ? { coveredBy: extra.coveredBy } : {}) })
    }
    if (isSevere) severe = true
  }
  const finish = (): Translation => {
    const merged = new Map<string, NativeLine>()
    for (const e of entries) {
      const kept = merged.get(e.text)
      if (kept === undefined) merged.set(e.text, { ...e, speaks: [...(e.speaks ?? [])] })
      else for (const sp of e.speaks ?? []) if (!(kept.speaks ?? []).includes(sp)) (kept.speaks ??= []).push(sp)
    }
    return {
      entries: [...merged.values()].sort((a, b) => a.tool.localeCompare(b.tool) || (a.spec ?? "").localeCompare(b.spec ?? "") || a.ruleId.localeCompare(b.ruleId)),
      untranslatable: untranslatable.sort((a, b) => a.ruleId.localeCompare(b.ruleId) || a.reason.localeCompare(b.reason)),
      retainByRules: severe || merged.size > 0,
    }
  }

  const verified = VERIFIED.has(input.harness)
  const every = input.harness === "opencode" ? OPENCODE_ASK_EVERY_TOOL : ASK_EVERY_TOOL
  const render = (kind: "exact" | "prefix", name: string, glob?: string, globStar = false) =>
    input.harness === "opencode" ? renderOpencodeAsk(kind, name, glob) : renderClaudeAsk(kind, name, glob, globStar)
  type Src = { key: string; id: string; pattern: string; from: NativeLine["from"] }
  /** Ask about every tool: the daemon then sees each call, and answers the way it does today for any call no rule names. */
  const askEveryTool = (s: Src, reason: UntranslatableReason, speaks = "*"): void => {
    if (!verified) return note(s.key, s.id, s.pattern, "harness_form_unverified", true, { onlyIfAsked: true, from: s.from })
    entries.push({ ...every, verdict: "ask", ruleId: s.id, from: s.from, speaks: [speaks] })
    note(s.key, s.id, s.pattern, reason, true, { coveredBy: every.text, from: s.from })
  }
  /** Ask about the named tool (wider than a rule on a field, a command or a case it cannot express); a name that cannot be spelled asks every tool. */
  const askTool = (s: Src, reason: UntranslatableReason, kind: "exact" | "prefix", name: string): void => {
    const line = verified ? render(kind, name) : undefined
    if (line === undefined) return askEveryTool(s, reason, kind === "prefix" ? `${name}*` : name)
    entries.push({ ...line, verdict: "ask", ruleId: s.id, from: s.from, speaks: [kind === "prefix" ? `${name}*` : name] })
    note(s.key, s.id, s.pattern, reason, true, { coveredBy: line.text, from: s.from })
  }

  const { sealed, unsealed } = input.rules
  // Nothing can be read: the gate asks the owner about everything, and every tool must ask.
  if (sealed.state === "unreadable" || (sealed.state === "absent" && unsealed.state === "unreadable") || input.sealMissing === true) {
    askEveryTool({ key: "rules", id: "rules", pattern: "*", from: "ask" }, "unsealed_or_unreadable")
    return finish()
  }
  if (sealed.state === "absent" && unsealed.state === "absent") return finish()

  const hPrefix = `harness:${input.harness}/`
  const ids = [input.agent, ...(input.launchers ?? [])]
  // The engine reads every layer for any identity of the chain that has no `operator` (the agent itself or a launcher): one such identity is enough.
  // That is not the same as the agent being unknown: a launcher that has none only widens the layers read, and the rules keep their precise lines.
  const identified = ids.every(i => i.operator !== undefined)
  const agentNamed = input.agent.operator !== undefined
  /** The layers of the named identities of the chain: a rule found elsewhere is there only because an identity of the chain has no operator. */
  const ownLayers = new Set<string>()

  const classify = (p: ParsedPattern): Kind => {
    if (!p.understood) return { k: "unknown" }
    // A lone `*` is the fallback (an unsealed copy never reads it); a prefix that reaches every tool of the harness is a rule like any other.
    if (p.toolKind === "any") return { k: "star" }
    if (p.toolKind === "category") return { k: "category" }
    const v = p.toolValue
    if (p.toolKind === "exact") {
      if (!v.startsWith("harness:")) return { k: "daemon" }
      return v.startsWith(hPrefix) ? { k: "tool", kind: "exact", name: v.slice(hPrefix.length) } : { k: "ignore" }
    }
    if (v.startsWith(hPrefix)) return v.length === hPrefix.length ? { k: "every" } : { k: "tool", kind: "prefix", name: v.slice(hPrefix.length) }
    // A shorter prefix (`h*`, `harness:cl*`) covers this harness whole.
    if (v.length > 0 && hPrefix.startsWith(v)) return { k: "every" }
    return v.startsWith("harness:") ? { k: "ignore" } : { k: "daemon" }
  }

  /** The layers the agent's answer can come from (its own chain and its launchers'), or every layer when it cannot be named. */
  const chains = (rules: ParsedRules): Layer[][] => {
    if (!identified) return [[...rules.layers.values()]]
    return [...ids.map(i => agentLayerKey(i.operator)), undefined].map(key => layerChain(rules, key !== undefined && rules.layers.has(key) ? key : undefined))
  }
  const markOwn = (rules: ParsedRules): void => {
    for (const i of ids) {
      const key = agentLayerKey(i.operator)
      if (i.operator !== undefined) for (const l of layerChain(rules, key !== undefined && rules.layers.has(key) ? key : undefined)) ownLayers.add(`${l.kind}:${l.name}`)
    }
  }
  const layersOf = (rules: ParsedRules): Layer[] => {
    const out = new Map<string, Layer>()
    for (const chain of chains(rules)) for (const l of chain) out.set(`${l.kind}:${l.name}`, l)
    return [...out.values()]
  }
  /**
   * Every `"*"` of a layer in a chain that can apply which is not an `allow`. Not only the nearest: the engine skips the `allow` star of an identity
   * that is not proved (`stepsThreeToFive`) and then reads the next one, so a farther `ask` or `deny` star can decide. An `allow` star gives nothing.
   */
  const writtenStars = (rules: ParsedRules): Array<{ key: string; id: string; layer: string; verdict: NativeLine["from"] }> => {
    const out = new Map<string, { key: string; id: string; layer: string; verdict: NativeLine["from"] }>()
    for (const chain of chains(rules)) for (const l of chain) if (l.star !== undefined && l.star !== "allow") out.set(`${l.kind}:${l.name}`, { key: `${l.kind}:${l.name}:*`, id: `${l.name}:*`, layer: `${l.kind}:${l.name}`, verdict: l.star })
    return [...out.values()]
  }

  const walk = (rules: Rule[], layer: Layer, copy: "sealed" | "unsealed"): void => {
    for (const r of rules) {
      // A written `allow` gives nothing: a lone `allow` is the daemon's to apply. A conditional one is a question: only the daemon reads the facts.
      if (copy === "unsealed" && letsThrough(r.decision)) continue
      if (r.decision === "allow" && r.when === undefined) continue
      const from = r.decision === "allow" ? "ask" : r.decision
      const text = r.pattern.text
      const s: Src = { key: `${layer.kind}:${layer.name}:${text}`, id: `${layer.name}:${text}`, pattern: text, from }
      const kind = classify(r.pattern)
      // An unsealed rule only ever makes a call stricter; a rule of an agent that cannot be named is asked at its tool: the daemon sorts it out.
      const coarse = copy === "unsealed" || !agentNamed
      const reason: UntranslatableReason = copy === "unsealed" ? "unsealed_or_unreadable" : "agent_not_identified"
      // Found only because a launcher has no operator: the line is the rule's own, and a distinct reason names the launcher.
      const viaLauncher = copy === "sealed" && agentNamed && !identified && !ownLayers.has(`${layer.kind}:${layer.name}`)
      switch (kind.k) {
        case "ignore": break
        case "unknown": note(s.key, s.id, text, "pattern_not_understood", false, { from }); break
        case "daemon": note(s.key, s.id, text, "daemon_door", false, { from }); break
        case "star": case "every": askEveryTool(s, coarse ? reason : viaLauncher ? "launcher_not_identified" : "star_fallback"); break
        case "category": note(s.key, s.id, text, coarse ? reason : "category_pattern", true, { onlyIfAsked: true, from }); break
        case "tool": {
          if (!verified) { note(s.key, s.id, text, "harness_form_unverified", true, { onlyIfAsked: true, from }); break }
          const p = r.pattern
          if (coarse) askTool(s, reason, kind.kind, kind.name)
          else if (p.field !== undefined) askTool(s, "field_pattern", kind.kind, kind.name)
          else {
            const line = render(kind.kind, kind.name, p.glob, p.globStar === true)
            if (line === undefined) askTool(s, "glob_not_expressible", kind.kind, kind.name)
            else {
              entries.push({ ...line, verdict: "ask", ruleId: s.id, from, speaks: [kind.kind === "prefix" ? `${kind.name}*` : kind.name] })
              if (viaLauncher) note(s.key, s.id, text, "launcher_not_identified", false, { coveredBy: line.text, from })
            }
          }
        }
      }
    }
  }
  if (sealed.state === "ok") markOwn(sealed.rules)
  if (sealed.state === "ok") for (const l of layersOf(sealed.rules)) walk(l.rules, l, "sealed")
  if (unsealed.state === "ok") for (const l of layersOf(unsealed.rules)) walk(l.rules, l, "unsealed")
  // A written `"*"` that asks or refuses is the daemon's fallback for every tool, so every tool asks. (An unsealed copy never reads its `"*"`.)
  if (sealed.state === "ok") {
    for (const st of writtenStars(sealed.rules)) askEveryTool({ key: st.key, id: st.id, pattern: "*", from: st.verdict }, !agentNamed ? "agent_not_identified" : !identified && !ownLayers.has(st.layer) ? "launcher_not_identified" : "star_fallback")
  }
  return finish()
}

/** Why a line that was not given to the harness leaves its rule unapplied when it does not ask. */
const NOT_APPLIED: Readonly<Record<NativeLine["from"], UntranslatableReason>> = { ask: "ask_not_applied", notify: "notify_not_applied", deny: "deny_not_applied" }

/**
 * A session that cannot send its requests to the daemon applies no `ask`: they are listed instead, each as a rule that only applies if the
 * harness asks. A `deny` written in them is NOT applied then (no line refuses it): the list says so, and the session fiche must show it.
 */
export function withoutAsk(t: Translation): Translation {
  const gone = new Set(t.entries.map(e => e.text))
  const standIn = t.untranslatable.map((u): Untranslatable => {
    if (u.coveredBy === undefined || !gone.has(u.coveredBy)) return u
    const { coveredBy: _line, ...rest } = u
    return { ...rest, onlyIfAsked: true }
  })
  return {
    entries: [],
    untranslatable: [...standIn, ...t.entries.map((e): Untranslatable => ({ ruleId: e.ruleId, pattern: e.text, reason: NOT_APPLIED[e.from], onlyIfAsked: true, ...(e.from === "notify" ? { notify: true as const } : {}) }))],
    retainByRules: t.retainByRules,
  }
}

export interface NativeSettings { deny?: readonly string[]; ask?: readonly string[]; allow?: readonly string[] }

/**
 * The settings with our `ask` lines added. Only adds, never removes: an operator's `deny` always wins over our `ask` (nothing to report), and our
 * `ask` beats an operator's `allow` (the daemon is then asked).
 */
export function mergeEntries(existing: NativeSettings, t: Translation): { deny: string[]; ask: string[]; allow: string[] } {
  const out = { deny: [...(existing.deny ?? [])], ask: [...(existing.ask ?? [])], allow: [...(existing.allow ?? [])] }
  for (const e of t.entries) if (!out.ask.includes(e.text)) out.ask.push(e.text)
  return out
}
