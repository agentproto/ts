/**
 * Older settings read as rules (AIP-7 §Rules, "Compatibility").
 *
 * `tools.modes` becomes common rules: `auto` reads `allow`; `approve` reads
 * `ask` (`approver: human` reads `[owner]`, `agent` reads `[delegate]`, `any`
 * reads `[delegate, owner]`); `human` is an alias of `approve`; `bypass` is
 * removed and reads `allow`. A rule written in `defaults` for the same pattern
 * wins over the old setting.
 *
 * An AIP-38 `tool:invoke` grant and an AIP-42 `allow` list are NOT read here:
 * they never give the verdict `allow`. Their denials arrive as an
 * `explicitDenial` on the call, computed by the daemon.
 */

import { parsePattern } from "./pattern.js"
import type { Layer, ParsedRules, ResponderStep, Rule, Verdict } from "./types.js"

interface StoredModeLine {
  mode?: unknown
  approver?: unknown
}

function responders(approver: unknown): ResponderStep[] | undefined {
  if (approver === "agent") return [{ who: "delegate" }]
  if (approver === "any") return [{ who: "delegate" }, { who: "owner" }]
  return undefined
}

/** `rules` with the lines of `tools.modes` added to its `defaults` layer; `rules` is not modified. */
export function withLegacyModes(rules: ParsedRules, modes: unknown): ParsedRules {
  if (typeof modes !== "object" || modes === null || Array.isArray(modes)) return rules
  const layers = new Map(rules.layers)
  const defaults: Layer = layers.get("defaults") ?? { name: "defaults", kind: "defaults", rules: [] }
  const written = new Set(defaults.rules.map(r => r.pattern.text))
  const added: Rule[] = []
  for (const [target, raw] of Object.entries(modes as Record<string, unknown>)) {
    if (written.has(target) || typeof raw !== "object" || raw === null) continue
    const line = raw as StoredModeLine
    let decision: Verdict
    if (line.mode === "auto" || line.mode === "bypass") decision = "allow"
    else if (line.mode === "approve" || line.mode === "human") decision = "ask"
    else continue
    let pattern
    try {
      pattern = parsePattern(target)
    } catch {
      // A line that is not a pattern of today's grammar is left to the old path.
      continue
    }
    const approver = decision === "ask" ? responders(line.approver) : undefined
    added.push({ legacy: true, pattern, decision, ...(approver ? { approver } : {}) })
  }
  layers.set("defaults", { ...defaults, rules: [...defaults.rules, ...added] })
  return { ...rules, layers }
}
