import { canonicalJson } from "./json.js"
import { parseNumber } from "./controls.js"
import { CourseError } from "./errors.js"
import type { Write } from "./schema.js"

/** "He writes it" guards (§2.8). Rejection reasons are fixed keys, never free text. */

export type WriteRejection = "too_short" | "equals_frame" | "equals_example" | "copy_of_agent" | "invalid_value"
export type WriteCheck = { accepted: true } | { accepted: false; reason: WriteRejection }

export const EXAMPLE_SIMILARITY_LIMIT = 0.9
export const COPY_WORDS = 8

/** Lowercase, punctuation and ellipses removed, whitespace collapsed. */
export function normalizeText(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
}
const words = (s: string) => normalizeText(s).split(" ").filter(Boolean)

/** Jaccard similarity over the word sets (1 for two empty texts). */
export function jaccard(a: string, b: string): number {
  const x = new Set(words(a))
  const y = new Set(words(b))
  if (x.size === 0 && y.size === 0) return 1
  let common = 0
  for (const w of x) if (y.has(w)) common++
  return common / (x.size + y.size - common)
}

/** True when the texts share `n` consecutive normalised words. */
export function sharesRun(a: string, b: string, n = COPY_WORDS): boolean {
  const wa = words(a)
  const wb = words(b)
  if (wa.length < n || wb.length < n) return false
  const grams = new Set<string>()
  for (let i = 0; i + n <= wb.length; i++) grams.add(wb.slice(i, i + n).join(" "))
  for (let i = 0; i + n <= wa.length; i++) if (grams.has(wa.slice(i, i + n).join(" "))) return true
  return false
}

export interface WriteGuardContext {
  /** Accepted `good` example answers for this write. */
  examples?: string[]
  /** `agent_message` of the last `step_report`, if any. */
  agentMessage?: string
}

function checkValues(write: Write, value: unknown): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const o = value as Record<string, unknown>
  const fields = write.fields ?? []
  if (Object.keys(o).some((k) => !fields.some((f) => f.key === k))) return false
  return fields.every((f) => {
    const v = o[f.key]
    if (f.kind === "number") {
      try {
        parseNumber(v)
        return true
      } catch (e) {
        if (e instanceof CourseError) return false
        throw e
      }
    }
    if (typeof v !== "string" || v.trim() === "") return false
    return f.kind === "choice" ? (f.options ?? []).includes(v) : true
  })
}

/** Checks a value against the guards of its write, in the contract's order. */
export function checkWrite(write: Write, value: unknown, ctx: WriteGuardContext = {}): WriteCheck {
  if (write.type === "drawing") {
    const ok =
      value !== null && typeof value === "object" && (value as { declared?: unknown }).declared === true &&
      ((value as { dictation?: unknown }).dictation === undefined || typeof (value as { dictation?: unknown }).dictation === "string")
    return ok ? { accepted: true } : { accepted: false, reason: "invalid_value" }
  }
  if (write.type === "values") return checkValues(write, value) ? { accepted: true } : { accepted: false, reason: "invalid_value" }
  if (typeof value !== "string") return { accepted: false, reason: "invalid_value" }
  if ([...value.trim()].length < write.min_chars) return { accepted: false, reason: "too_short" }
  if (write.frame !== undefined && normalizeText(value) === normalizeText(write.frame)) return { accepted: false, reason: "equals_frame" }
  if ((ctx.examples ?? []).some((e) => jaccard(value, e) >= EXAMPLE_SIMILARITY_LIMIT)) return { accepted: false, reason: "equals_example" }
  if (ctx.agentMessage !== undefined && sharesRun(value, ctx.agentMessage)) return { accepted: false, reason: "copy_of_agent" }
  return { accepted: true }
}

/** The text a judge reads for a write: the string itself, or the canonical JSON of a `values` write. */
export function writeAsText(value: unknown): string {
  return typeof value === "string" ? value : canonicalJson(value)
}
