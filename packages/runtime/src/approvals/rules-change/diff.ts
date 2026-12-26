/**
 * What a proposed `approvals.rules` block changes, said in words the owner can act on (AIP-7, "Writing rules").
 * The whole block is shown beside it: this summary orders the reading, it never replaces it.
 *
 * Every rule is compared where it sits: the layer (`defaults`, `groups.<name>`, `agents.<key>`) and its pattern.
 * A verdict that gets lighter, a rule that disappears, and a new `allow` are loosening; the opposite is tightening;
 * a change of responders, exception or `extends` is listed apart because it moves who answers, not what is answered.
 */

import { letsThrough, VERDICT_RANK, type Verdict } from "../rules/types.js"

/** A Map, not an object: a verdict such as "constructor" or "toString" read from an unvalidated copy finds nothing here. */
const RANK: ReadonlyMap<string, number> = new Map(Object.entries(VERDICT_RANK))

interface Entry {
  /** How the owner reads the place of this rule: names and patterns come from the agent and are shown escaped. */
  label: string
  verdict: string | undefined
  /** Everything but the verdict, as one comparable string. */
  extra: string
  /** A list of rules, whole and escaped: its effect depends on facts, so any change of it is read as able to loosen. */
  list?: string
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

/**
 * A name or a pattern the agent wrote, shown as a JSON string with everything that does not print plainly written out:
 * line breaks and other control characters, invisible spaces and marks, and the marks that turn the writing direction.
 * A name can then never start a line of its own or hide what follows it.
 */
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u2000-\u200f\u2028-\u202f\u205f-\u206f\u3000\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g
export const shown = (name: string): string => JSON.stringify(name).replace(UNPRINTABLE, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)

const stable = (v: unknown): string =>
  Array.isArray(v) ? `[${v.map(stable).join(",")}]` : isRecord(v) ? `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${stable(v[k])}`).join(",")}}` : (JSON.stringify(v) ?? "null")

function ruleEntry(label: string, value: unknown): Entry {
  if (Array.isArray(value)) return { label, verdict: undefined, extra: stable(value), list: shown(stable(value)) }
  if (typeof value === "string") return { label, verdict: value, extra: "" }
  if (isRecord(value)) {
    const { decision, ...rest } = value
    return { label, verdict: typeof decision === "string" ? decision : undefined, extra: stable(rest) }
  }
  return { label, verdict: undefined, extra: stable(value) }
}

/** The key says where a rule sits without ambiguity (a JSON list); the label is what the owner reads. */
function layerEntries(section: string, name: string | undefined, layer: unknown, out: Map<string, Entry>): void {
  if (!isRecord(layer)) return
  const at = name === undefined ? section : `${section}.${shown(name)}`
  const put = (item: string, label: string, entry: (label: string) => Entry): void => void out.set(JSON.stringify([section, name ?? null, item]), entry(`${at} ${label}`))
  if ("*" in layer) put("*", '"*"', l => ruleEntry(l, layer["*"]))
  for (const key of ["approver", "exception", "extends"]) if (key in layer) put(`@${key}`, key, label => ({ label, verdict: undefined, extra: stable(layer[key]) }))
  if (isRecord(layer.rules)) for (const [pattern, rule] of Object.entries(layer.rules)) put(`rule:${pattern}`, shown(pattern), l => ruleEntry(l, rule))
}

function flatten(block: unknown): Map<string, Entry> {
  const out = new Map<string, Entry>()
  if (!isRecord(block)) return out
  layerEntries("defaults", undefined, block.defaults, out)
  for (const section of ["groups", "agents"] as const) {
    const layers = block[section]
    if (isRecord(layers)) for (const [name, layer] of Object.entries(layers)) layerEntries(section, name, layer, out)
  }
  return out
}

export interface RulesDiff {
  loosens: string[]
  tightens: string[]
  /** Responders, exception or `extends` changed, and removed `allow` rules whose effect depends on what is left. */
  other: string[]
  /** Lines that reach every agent (`defaults`) or a group. */
  wide: string[]
}

/** A verdict the daemon does not know comes from an unvalidated copy: it is shown as escaped text, never raw. */
const word = (e: Entry | undefined): string => (e === undefined ? "no rule" : e.verdict === undefined ? "responders" : RANK.has(e.verdict) ? e.verdict : shown(e.verdict))

/**
 * The words of a change, with one rule: only a `deny` that is added, or a verdict raised in the same place, TIGHTENS.
 * Whatever can loosen is in `loosens`: a new `allow` or `notify`, a new `ask` (an agent's `ask` under a common `deny` loosens it),
 * a verdict lowered, a `deny`, `ask` or `notify` removed. What depends on the rest of the block goes to `other`, and the line
 * says so: a removed `allow`, a changed `extends`, `approver`, `exception` or `"*"` that keeps its verdict.
 */
export function diffRules(before: unknown, after: unknown): RulesDiff {
  const a = flatten(before)
  const b = flatten(after)
  const diff: RulesDiff = { loosens: [], tightens: [], other: [], wide: [] }
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    const was = a.get(key)
    const now = b.get(key)
    if (was !== undefined && now !== undefined && was.verdict === now.verdict && was.extra === now.extra) continue
    const wasRank = was?.verdict === undefined ? undefined : RANK.get(was.verdict)
    const nowRank = now?.verdict === undefined ? undefined : RANK.get(now.verdict)
    const label = (now ?? was)!.label
    if (was?.list !== undefined || now?.list !== undefined) {
      const whole = `${label}: ${was?.list ?? word(was)} -> ${now?.list ?? word(now)}`
      diff.loosens.push(whole)
      if (key.startsWith('["defaults"') || key.startsWith('["groups"')) diff.wide.push(whole)
      continue
    }
    const line = was !== undefined && now !== undefined && was.verdict === now.verdict ? `${label}: ${word(now)}, but who answers or what it extends changes` : `${label}: ${word(was)} -> ${word(now)}`
    const depends = `${line} (depends on the rest of the block)`
    // A verdict nobody knows that becomes `allow` is a loosening: whatever it meant, it now lets the call through.
    if (wasRank === undefined && was?.verdict !== undefined && now?.verdict !== undefined && nowRank !== undefined && letsThrough(now.verdict as Verdict)) diff.loosens.push(line)
    else if (wasRank === undefined && nowRank === undefined) diff.other.push(depends)
    else if (was === undefined && nowRank !== undefined) (nowRank === VERDICT_RANK.deny ? diff.tightens : diff.loosens).push(line)
    else if (now === undefined && wasRank !== undefined) (wasRank === VERDICT_RANK.allow ? diff.other : diff.loosens).push(wasRank === VERDICT_RANK.allow ? depends : line)
    else if (wasRank !== undefined && nowRank !== undefined && nowRank > wasRank) diff.tightens.push(line)
    else if (wasRank !== undefined && nowRank !== undefined && nowRank < wasRank) diff.loosens.push(line)
    else diff.other.push(depends)
    if (key.startsWith('["defaults"') || key.startsWith('["groups"')) diff.wide.push(line)
  }
  return diff
}

export const verdictRank = (v: Verdict): number => RANK.get(v) ?? 0

export function describeDiff(diff: RulesDiff): string {
  const part = (title: string, lines: string[]): string => (lines.length === 0 ? "" : `${title}:\n${lines.map(l => `  ${l}`).join("\n")}\n`)
  const text = [part("Loosens", diff.loosens), part("Tightens", diff.tightens), part("Changes who answers or what is left", diff.other), part("Reaches every agent or a group", diff.wide)].join("")
  return text === "" ? "No rule changes." : text.trimEnd()
}
