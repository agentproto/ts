/**
 * Flag parsing for `catalog-sync audit-endpoints`, kept pure so the contract —
 * which flags exist, and what a bad one does — is testable without spawning a
 * process.
 *
 * Every argument is checked against the documented set. An unknown flag is an
 * error, not a positional no-op: a scheduled job that keeps auditing with
 * defaults after a typo has silently stopped auditing anything.
 */

export interface AuditArgsOptions {
  /** Compare only the first N routes (0 = every route). */
  limit?: number
  ratioFactor?: number
  percentChange?: number
  maxAgeDays?: number
  /** Render the report saved here instead of fetching anything. */
  report?: string
}

export interface AuditArgs {
  /** `--json`: machine-readable report on stdout. */
  json: boolean
  options: AuditArgsOptions
}

export type AuditArgsResult = { ok: true; args: AuditArgs } | { ok: false; error: string }

/** The options a numeric flag writes: named so a path flag cannot land in one. */
type NumericOptionKey = "limit" | "ratioFactor" | "percentChange" | "maxAgeDays"

/** Flags that carry a number, and the option each one sets. */
const VALUE_FLAGS = new Map<string, { key: NumericOptionKey; allowZero: boolean }>([
  // 0 is meaningful here: the run reads it as "every route".
  ["--limit", { key: "limit", allowZero: true }],
  ["--ratio", { key: "ratioFactor", allowZero: false }],
  ["--percent", { key: "percentChange", allowZero: false }],
  ["--max-age-days", { key: "maxAgeDays", allowZero: false }],
])

const BOOLEAN_FLAGS = new Set(["--json"])

/** Flags that carry a path rather than a number. */
const PATH_FLAGS = new Map<string, "report">([["--report", "report"]])

export function parseAuditArgs(argv: readonly string[]): AuditArgsResult {
  const options: AuditArgsOptions = {}
  let json = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (BOOLEAN_FLAGS.has(arg)) {
      json = true
      continue
    }
    const pathKey = PATH_FLAGS.get(arg)
    if (pathKey !== undefined) {
      const value = argv[i + 1]
      if (value === undefined || value.startsWith("--")) {
        return { ok: false, error: `${arg} expects a file path` }
      }
      options[pathKey] = value
      i++
      continue
    }
    const spec = VALUE_FLAGS.get(arg)
    if (!spec) return { ok: false, error: `unknown argument "${arg}"` }
    const raw = argv[i + 1]
    if (raw === undefined || raw.startsWith("--")) {
      return { ok: false, error: `${arg} expects a value` }
    }
    const value = Number(raw)
    if (!Number.isFinite(value) || value < 0 || (value === 0 && !spec.allowZero)) {
      const expected = spec.allowZero ? "a non-negative number" : "a positive number"
      return { ok: false, error: `${arg} expects ${expected}, got "${raw}"` }
    }
    options[spec.key] = value
    i++
  }
  return { ok: true, args: { json, options } }
}
