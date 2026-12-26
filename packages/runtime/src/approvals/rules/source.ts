/**
 * Loading the two copies of the rules the resolution reads (see `resolve.ts`):
 * the SEALED copy, which decides, and the UNSEALED block found in the
 * configuration, which can only make a call stricter. Reads, never writes.
 */

import { hashRulesBlock, readRulesSeal, type SealRead } from "./seal.js"
import { withLegacyModes } from "./legacy.js"
import { parseRulesBlock } from "./parse.js"
import type { ParsedRules, RuleReport, RulesInput, RulesState } from "./types.js"

/** The loaded configuration, read as plain data (`approvals.rules`, `tools.modes`). */
export type RulesConfigView = object

function own(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) return undefined
  return (value as Record<string, unknown>)[key]
}

function ownRules(config: RulesConfigView | undefined): unknown {
  return own(own(config, "approvals"), "rules")
}

/** A rule of a space this reader does not know is kept as written and never applied (AIP-7, open spaces). */
function notUnderstood(rules: ParsedRules, copy: "sealed" | "unsealed"): RuleReport[] {
  const reports: RuleReport[] = []
  for (const layer of rules.layers.values()) {
    for (const rule of layer.rules) {
      if (rule.pattern.understood) continue
      reports.push({
        code: "rule_not_understood",
        message: `the ${copy} rule ${layer.name}:${rule.pattern.text} names a space this reader does not know; it is kept as written and not applied`,
      })
    }
  }
  return reports
}

/** A rule that cannot be read is rejected alone, and said. */
const rejectedReports = (rules: ParsedRules, copy: "sealed" | "unsealed"): RuleReport[] =>
  [...new Set(rules.rejected)].map(reason => ({ code: "rule_rejected", message: `a ${copy} rule cannot be read and does not apply; the calls it names are asked, or stay refused where it says \`deny\`: ${reason}` }))

/** A `notify` of the unsealed copy is never applied (a session never writes itself one): said, rule by rule. */
function ignoredNotify(rules: ParsedRules): RuleReport[] {
  const ids: string[] = []
  for (const layer of rules.layers.values()) {
    for (const rule of layer.rules) if (rule.rejected === undefined && rule.decision === "notify") ids.push(`${layer.name}:${rule.pattern.text}`)
    if (layer.star === "notify") ids.push(`${layer.name}:*`)
  }
  if (ids.length === 0) return []
  return [{ code: "unsealed_notify_ignored", message: `a \`notify\` not written by a proven human is ignored: ${ids.join(", ")}` }]
}

/** Build the input of `resolvePolicy` from the configuration and the daemon's state directory. */
export function loadRulesInput(config: RulesConfigView | undefined, stateDir: string, readSeal: SealRead = readRulesSeal(stateDir)): RulesInput {
  const reports: RuleReport[] = []
  const seal = readSeal
  const written = ownRules(config)

  let sealed: RulesState = { state: "absent" }
  if (seal.kind === "corrupt") {
    reports.push({ code: "seal_corrupt", message: `the rules seal cannot be trusted: ${seal.reason}` })
  } else if (seal.kind === "ok") {
    const parsed = parseRulesBlock(seal.seal.block)
    if (parsed.state === "ok") {
      // Report after the older settings are merged: a legacy line of an unknown space is kept and not applied too.
      const rules = withLegacyModes(parsed.rules, own(own(config, "tools"), "modes"))
      reports.push(...notUnderstood(rules, "sealed"), ...rejectedReports(rules, "sealed"))
      sealed = { state: "ok", rules }
    } else {
      sealed = parsed
      if (parsed.state === "unreadable") reports.push({ code: "sealed_unreadable", message: `the sealed rules cannot be read: ${parsed.reason}` })
    }
  }

  let unsealed: RulesState = { state: "absent" }
  const identical = seal.kind === "ok" && written !== undefined && hashRulesBlock(written) === seal.seal.hash
  if (seal.kind === "ok" && !identical) {
    reports.push({
      code: "unsealed_change",
      message: written === undefined
        ? "the sealed rules are no longer in the configuration; the sealed copy stays in force"
        : "the rules in the configuration differ from the sealed copy; the sealed copy stays in force and the difference can only tighten",
    })
  } else if (seal.kind !== "ok" && written !== undefined) {
    reports.push({ code: "unsealed_rules", message: "rules in the configuration were not written by a proven human; they can only tighten" })
  }
  if (!identical && written !== undefined) {
    unsealed = parseRulesBlock(written)
    if (unsealed.state === "ok") reports.push(...notUnderstood(unsealed.rules, "unsealed"), ...rejectedReports(unsealed.rules, "unsealed"), ...ignoredNotify(unsealed.rules))
    if (unsealed.state === "unreadable") reports.push({ code: "unsealed_unreadable", message: `the rules in the configuration cannot be read: ${unsealed.reason}` })
  }
  return { sealed, unsealed, reports }
}
