import { defineQuotaReader } from "../registry.js"
import type {
  QuotaProfile,
  QuotaReadContext,
  QuotaReadFailure,
  QuotaReadFailureCode,
  QuotaReader,
  QuotaStatus,
  QuotaWindow,
} from "../types.js"
import { buildQuotaStatus } from "../build.js"

/** The CLI surface this reader parses, as reported in `QuotaStatus.source`. */
export const ANTIGRAVITY_USAGE_SOURCE = "antigravity:agy-usage"

/**
 * A typed failure the host's `readUsageJson` can throw to tell this reader
 * WHY the read failed (rather than collapsing every negative into
 * `provider_unreachable`). The quota package itself never spawns anything —
 * the host injects the CLI call — so this is the one channel for a specific
 * code. Anything else thrown is reported as `provider_unreachable`.
 */
export class AntigravityUsageError extends Error {
  readonly code: QuotaReadFailureCode
  constructor(code: QuotaReadFailureCode, message: string) {
    super(message)
    this.name = "AntigravityUsageError"
    this.code = code
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v)
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined
}

/** Lowercase, ASCII-slug a label for use in a stable window id. */
function slug(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
}

/**
 * A provider reset time is only meaningful when it is in the future of the
 * epoch. `agy usage --json` reports an UNTOUCHED bucket as 100 % remaining
 * with `reset_time: "1970-01-01T00:00:00Z"` — exposing that as `resetsAt`
 * would read as a reset that already happened decades ago. Omit it instead.
 */
function resetsAtOf(value: unknown): string | undefined {
  let ms: number | undefined
  if (typeof value === "string") {
    ms = Date.parse(value)
  } else if (typeof value === "number" && Number.isFinite(value)) {
    // `reset_time` is documented as ISO, but tolerate an epoch number: below
    // 1e12 it is seconds, above it is milliseconds.
    ms = value < 1e12 ? value * 1000 : value
  }
  if (ms === undefined || Number.isNaN(ms)) return undefined
  const date = new Date(ms)
  // 1970-01-01T00:00:00Z (or anything before it) means "no reset scheduled".
  if (date.getUTCFullYear() <= 1970) return undefined
  return date.toISOString()
}

/** remaining_fraction ∈ [0,1] (or a percent field) → 0-100, or undefined. */
function remainingPctOf(bucket: Record<string, unknown>): number | undefined {
  const fraction = num(bucket.remaining_fraction) ?? num(bucket.remainingFraction)
  if (fraction !== undefined) {
    if (fraction < 0 || fraction > 1) return undefined
    return Math.min(100, Math.max(0, Math.round(fraction * 100)))
  }
  const pct = num(bucket.remaining_pct) ?? num(bucket.remainingPct) ?? num(bucket.remaining_percent)
  if (pct !== undefined) {
    if (pct < 0 || pct > 100) return undefined
    return Math.round(pct)
  }
  return undefined
}

function windowOf(bucket: Record<string, unknown>, groupSlug: string, index: number): QuotaWindow | undefined {
  const remainingPct = remainingPctOf(bucket)
  if (remainingPct === undefined) return undefined
  const bucketId = typeof bucket.id === "string" ? bucket.id : undefined
  const windowLabel = typeof bucket.window === "string" ? bucket.window : undefined
  const suffix = slug(windowLabel ?? bucketId ?? `bucket-${index}`)
  const id = groupSlug !== "" ? `${groupSlug}-${suffix}` : suffix
  const resetsAt = resetsAtOf(bucket.reset_time ?? bucket.resetTime ?? bucket.resets_at ?? bucket.resetsAt)
  return {
    id,
    remainingPct,
    ...(resetsAt !== undefined ? { resetsAt } : {}),
  }
}

/** Parse the structured `command.data.groups[].buckets[]` shape. */
function windowsFromGroups(json: unknown): QuotaWindow[] {
  if (!isRecord(json)) return []
  const command = isRecord(json.command) ? json.command : undefined
  const data = command && isRecord(command.data) ? command.data : undefined
  const groups = data && Array.isArray(data.groups) ? data.groups : undefined
  if (!groups) return []
  const out: QuotaWindow[] = []
  for (const group of groups) {
    if (!isRecord(group)) continue
    const groupName = typeof group.name === "string" ? group.name : ""
    const groupSlug = slug(groupName)
    const buckets = Array.isArray(group.buckets) ? group.buckets : []
    buckets.forEach((bucket, index) => {
      if (!isRecord(bucket)) return
      const window = windowOf(bucket, groupSlug, index)
      if (window) out.push(window)
    })
  }
  return out
}

/**
 * Fallback: parse the tab-separated text form `agy usage` prints:
 *
 *   Gemini Models\tWeekly Limit Remaining\t83%\t2026-12-08T13:55:18Z
 *
 * Only used when the structured shape moved; a 100 % bucket with a 1970
 * reset is kept as a window with no `resetsAt`.
 */
function windowsFromText(text: string): QuotaWindow[] {
  const out: QuotaWindow[] = []
  for (const line of text.split(/\r?\n/)) {
    const cells = line.split("\t").map(c => c.trim())
    if (cells.length < 3) continue
    const [group, label, pctCell, resetCell] = cells
    if (!group || !label) continue
    const pct = Number.parseInt(pctCell?.replace("%", "") ?? "", 10)
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) continue
    const lower = label.toLowerCase()
    const windowLabel =
      lower.includes("five hour") || lower.includes("5 hour") || lower.includes("5h")
        ? "5h"
        : lower.includes("weekly") || lower.includes("week")
          ? "weekly"
          : slug(label)
    const groupSlug = slug(group)
    const id = groupSlug !== "" ? `${groupSlug}-${windowLabel}` : windowLabel
    const resetsAt = resetCell ? resetsAtOf(resetCell) : undefined
    out.push({ id, remainingPct: pct, ...(resetsAt !== undefined ? { resetsAt } : {}) })
  }
  return out
}

/**
 * PURE: parse `agy usage --json` into a `QuotaStatus`. Never throws; an
 * unrecognised payload yields `undefined` (never a fabricated window).
 *
 * Antigravity reports TWO independent quota groups (Gemini models and the
 * third-party Claude/GPT models), each with a five-hour and a weekly bucket.
 * Every bucket becomes its own `QuotaWindow` whose id names both the group
 * and the window (e.g. `gemini-models-5h`, `claude-and-gpt-models-weekly`),
 * so a consumer can tell which model family a figure belongs to.
 */
export function quotaFromAntigravityUsageJson(input: {
  profileRef: string
  json: unknown
  now?: () => Date
}): QuotaStatus | undefined {
  try {
    const { json } = input
    let windows = windowsFromGroups(json)
    if (windows.length === 0) {
      const text =
        typeof json === "string"
          ? json
          : isRecord(json) && typeof json.response === "string"
            ? json.response
            : undefined
      if (text !== undefined) windows = windowsFromText(text)
    }
    if (windows.length === 0) return undefined
    return buildQuotaStatus({
      profileRef: input.profileRef,
      basis: "provider",
      source: ANTIGRAVITY_USAGE_SOURCE,
      windows,
      ...(input.now ? { now: input.now } : {}),
    })
  } catch {
    return undefined
  }
}

export interface AntigravityQuotaReaderOptions {
  /**
   * Read `agy usage --json` and return the parsed JSON (or the raw text).
   * The quota package never spawns a process: the host wires this to the
   * CLI, bounded by its own timeout. Throw `AntigravityUsageError` to report
   * a specific failure; anything else is treated as `provider_unreachable`.
   */
  readUsageJson: () => Promise<unknown>
}

function fail(ctx: QuotaReadContext, failure: QuotaReadFailure): undefined {
  try {
    ctx.reportFailure?.(failure)
  } catch {
    // a diagnostic sink must never break the read
  }
  return undefined
}

/**
 * Antigravity subscription quota reader. It reads the account's quota through
 * the provider's own `usage` command, so it never touches the profile's OAuth
 * credential and spends nothing. Basis is `provider` (the command is a
 * documented surface). Never throws; every failure goes through
 * `ctx.reportFailure` and no token or path is echoed.
 */
export function createAntigravityQuotaReader(opts: AntigravityQuotaReaderOptions): QuotaReader {
  return defineQuotaReader({
    id: "antigravity-usage",
    supports: (p: QuotaProfile): boolean => p.endpoint === "google",
    read: async (profile, ctx) => {
      try {
        let json: unknown
        try {
          json = await opts.readUsageJson()
        } catch (err) {
          if (err instanceof AntigravityUsageError) {
            return fail(ctx, { code: err.code, message: err.message })
          }
          const name = err instanceof Error ? err.name : "error"
          return fail(ctx, {
            code: "provider_unreachable",
            message: `Could not read Antigravity quota usage (${name}).`,
          })
        }
        if (json === undefined || json === null) {
          return fail(ctx, {
            code: "provider_unreachable",
            message: "The Antigravity usage command produced no output.",
          })
        }
        const status = quotaFromAntigravityUsageJson({
          profileRef: profile.profileRef,
          json,
          ...(ctx.now ? { now: ctx.now } : {}),
        })
        if (status) return status
        return fail(ctx, {
          code: "no_usable_figures",
          message: "The Antigravity usage command answered but with no recognisable quota windows.",
        })
      } catch {
        return undefined
      }
    },
  })
}
