/** Parsing of a judge's reply: the mandatory `VERDICT:` line and the optional fenced JSON block (moved out of `supervisor.ts`, unchanged). */
import type { JudgeVerdict, VerdictSeverity } from "../sessions/event-bus.js"

/**
 * Parse the judge verdict from its final reply. Scans for `VERDICT: PASS|FAIL`
 * (case-insensitive) and returns the LAST occurrence. Returns null when no
 * verdict line is present → caller treats as FAIL (fail-safe).
 */
export function parseVerdict(text: string): "PASS" | "FAIL" | null {
  const re = /VERDICT:\s*(PASS|FAIL)/gi
  let last: "PASS" | "FAIL" | null = null
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    last = m[1]!.toUpperCase() as "PASS" | "FAIL"
  }
  return last
}

/** The fixed severity vocabulary a judge's JSON verdict may use. */
const KNOWN_SEVERITIES = new Set<VerdictSeverity>([
  "info",
  "low",
  "medium",
  "high",
  "critical",
])
/** An unrecognized/missing severity collapses to "medium" — a visible,
 *  neutral default rather than silently dropping the finding or guessing an
 *  extreme the judge never actually said. */
function coerceSeverity(v: unknown): VerdictSeverity {
  return typeof v === "string" && KNOWN_SEVERITIES.has(v as VerdictSeverity)
    ? (v as VerdictSeverity)
    : "medium"
}

/**
 * Parse a structured JSON verdict from the judge's reply (WP-D). Looks for
 * fenced ` ```json ... ``` ` blocks first (the documented, robust form —
 * handles multi-line `findings` arrays); if none are present, falls back to
 * the last bare `{...}` object that mentions `"decision"` (best-effort only:
 * a flat-object regex, so it won't reliably capture a bare-object `findings`
 * array with its own nested braces — the fenced form is what the instruction
 * asks for precisely to avoid that). Tries candidates from LAST to FIRST
 * (mirrors `parseVerdict`'s "last occurrence wins" semantics — a judge
 * revising itself mid-reply is trusted on its final word) and returns the
 * first one that parses to a valid `{decision: "PASS"|"FAIL"}` shape. Returns
 * null when nothing validates — caller falls back to `parseVerdict`.
 */
export function parseJsonVerdict(text: string): JudgeVerdict | null {
  const candidates: string[] = []
  const fenceRe = /```json\s*([\s\S]*?)```/gi
  let fm: RegExpExecArray | null
  while ((fm = fenceRe.exec(text)) !== null) candidates.push(fm[1]!)
  if (candidates.length === 0) {
    const bareRe = /\{[^{}]*"decision"[^{}]*\}/gi
    let bm: RegExpExecArray | null
    while ((bm = bareRe.exec(text)) !== null) candidates.push(bm[0]!)
  }
  for (let i = candidates.length - 1; i >= 0; i--) {
    let parsed: unknown
    try {
      parsed = JSON.parse(candidates[i]!.trim())
    } catch {
      continue
    }
    if (typeof parsed !== "object" || parsed === null) continue
    const decision = (parsed as Record<string, unknown>).decision
    if (decision !== "PASS" && decision !== "FAIL") continue
    const verdict: JudgeVerdict = { decision }
    const summary = (parsed as Record<string, unknown>).summary
    if (typeof summary === "string") verdict.summary = summary
    const findings = (parsed as Record<string, unknown>).findings
    if (Array.isArray(findings)) {
      verdict.findings = findings
        .filter((f): f is Record<string, unknown> => typeof f === "object" && f !== null)
        .map(f => ({
          severity: coerceSeverity(f.severity),
          ...(typeof f.file === "string" ? { file: f.file } : {}),
          note: typeof f.note === "string" ? f.note : "",
        }))
    }
    return verdict
  }
  return null
}
