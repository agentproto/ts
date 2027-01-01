/**
 * I/O half of the per-host price audit: read the committed panels, fetch the
 * live ones, and hand both to the pure rules in `endpoint-audit.ts`.
 *
 * Why it compares against the COMMITTED snapshot rather than running after a
 * refresh: the question a scheduled job must answer is "is what we published
 * still what the router charges". `generate --refresh` overwrites the snapshot,
 * so by then the two sides are the same file and nothing can be compared. This
 * runs BEFORE the refresh, on the same public keyless routes the generators
 * read.
 */

import { existsSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { todayIso } from "./added-at.js"
import {
  DEFAULT_DRIFT_PERCENT_CHANGE,
  DEFAULT_DRIFT_RATIO_FACTOR,
  DEFAULT_MAX_AGE_DAYS,
  endpointDrifts,
  endpointPanelAge,
  type EndpointAgeVerdict,
  type EndpointDrift,
  type EndpointRate,
} from "./endpoint-audit.js"

const __dirname = dirname(fileURLToPath(import.meta.url))

/** See `runner.ts`: both `src/` and `dist/` sit one level under the package. */
function catalogSyncDir(): string {
  return resolve(__dirname, "..")
}

const OPENROUTER_ENDPOINTS_URL = "https://openrouter.ai/api/v1/models/{id}/endpoints"
const ENDPOINTS_SNAPSHOT_ID = "llm-openrouter-endpoints"
const OPENROUTER_ENDPOINTS_LEDGER = "llm-openrouter-endpoints"
const HUGGINGFACE_LEDGER = "llm-huggingface"
const FETCH_TIMEOUT_MS = 15_000
const CONCURRENCY = 6

export interface EndpointAuditOptions {
  /** Compare only the first N routes of the committed panel (0 or absent = all). */
  limit?: number
  /** Flag a host whose price moved by more than this factor (default 2). */
  ratioFactor?: number
  /** … or by this many percent (default 20). */
  percentChange?: number
  /** Age past which a panel is reported stale (default 30 days). */
  maxAgeDays?: number
  /** Injected for tests; the CLI leaves it unset. */
  fetchJson?: (url: string) => Promise<unknown>
  /** Injected for tests. */
  today?: string
}

export interface EndpointAuditRouteDrift {
  route: string
  drifted: EndpointDrift[]
}

export interface EndpointAuditRouteAge {
  source: "openrouter" | "huggingface"
  route: string
  asOf: string | null
  verdict: EndpointAgeVerdict
}

export interface EndpointAuditReport {
  asOf: string
  /** Routes whose live panel was compared; skipped ones were unreachable. */
  compared: number
  unreachable: string[]
  drifted: EndpointAuditRouteDrift[]
  stale: EndpointAuditRouteAge[]
  /** Panels with no usable date: reported, never counted as fresh. */
  unknownAge: EndpointAuditRouteAge[]
  thresholds: { ratioFactor: number; percentChange: number; maxAgeDays: number }
}

/** Per-token USD strings (OpenRouter's own scale) → USD per 1M tokens. */
function per1m(price: unknown): number | undefined {
  if (typeof price !== "string") return undefined
  const value = Number(price)
  if (!Number.isFinite(value)) return undefined
  return Math.round(value * 1_000_000 * 1_000_000) / 1_000_000
}

/** Rows of one model's committed OpenRouter panel as rate rows, keyed by tag. */
function committedPanel(rows: unknown): EndpointRate[] {
  if (!Array.isArray(rows)) return []
  const out: EndpointRate[] = []
  for (const row of rows) {
    if (!row || typeof row !== "object") continue
    const entry = row as {
      tag?: unknown
      provider_name?: unknown
      pricing?: { prompt?: unknown; completion?: unknown }
    }
    const tag =
      typeof entry.tag === "string" && entry.tag.length > 0
        ? entry.tag
        : typeof entry.provider_name === "string"
          ? entry.provider_name
          : undefined
    const inputPer1M = per1m(entry.pricing?.prompt)
    const outputPer1M = per1m(entry.pricing?.completion)
    if (!tag || inputPer1M === undefined || outputPer1M === undefined) continue
    out.push({ tag, inputPer1M, outputPer1M })
  }
  return out
}

/** The same rows from a live `/endpoints` response. */
function livePanel(payload: unknown): EndpointRate[] {
  const data = (payload as { data?: { endpoints?: unknown } } | undefined)?.data?.endpoints
  return committedPanel(data)
}

function readJson(path: string): unknown {
  if (!existsSync(path)) return undefined
  try {
    return JSON.parse(readFileSync(path, "utf8"))
  } catch {
    return undefined
  }
}

async function defaultFetchJson(url: string): Promise<unknown> {
  const res = await fetch(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`)
  return res.json()
}

/** Age verdicts for every route of a `fetched-at` ledger. */
function ledgerAges(
  ledgerId: string,
  source: EndpointAuditRouteAge["source"],
  today: string,
  maxAgeDays: number,
): EndpointAuditRouteAge[] {
  const path = join(catalogSyncDir(), "ledger", `${ledgerId}.json`)
  const ledger = readJson(path)
  if (!ledger || typeof ledger !== "object") return []
  const out: EndpointAuditRouteAge[] = []
  for (const [route, entry] of Object.entries(ledger as Record<string, unknown>)) {
    const asOf =
      entry && typeof entry === "object" && typeof (entry as { fetchedAt?: unknown }).fetchedAt === "string"
        ? (entry as { fetchedAt: string }).fetchedAt
        : null
    out.push({ source, route, asOf, verdict: endpointPanelAge(asOf, today, maxAgeDays) })
  }
  return out.sort((a, b) => a.route.localeCompare(b.route))
}

/**
 * Run the audit. Never throws for an unreachable route: a router outage is
 * reported in `unreachable`, because "we could not check" must not read as
 * "the published price is wrong".
 */
export async function runEndpointAudit(
  options: EndpointAuditOptions = {},
): Promise<EndpointAuditReport> {
  const today = options.today ?? todayIso()
  const ratioFactor = options.ratioFactor ?? DEFAULT_DRIFT_RATIO_FACTOR
  const percentChange = options.percentChange ?? DEFAULT_DRIFT_PERCENT_CHANGE
  const maxAgeDays = options.maxAgeDays ?? DEFAULT_MAX_AGE_DAYS
  const fetchJson = options.fetchJson ?? defaultFetchJson

  const snapshot = readJson(
    join(catalogSyncDir(), "snapshots", `${ENDPOINTS_SNAPSHOT_ID}.json`),
  ) as { endpoints?: Record<string, unknown> } | undefined
  const routes = Object.keys(snapshot?.endpoints ?? {}).sort()
  const selected = options.limit && options.limit > 0 ? routes.slice(0, options.limit) : routes

  const drifted: EndpointAuditRouteDrift[] = []
  const unreachable: string[] = []
  let compared = 0
  let cursor = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor++
      const route = selected[index]
      if (route === undefined) return
      const before = committedPanel(snapshot?.endpoints?.[route])
      if (before.length === 0) continue
      let payload: unknown
      try {
        payload = await fetchJson(OPENROUTER_ENDPOINTS_URL.replace("{id}", route))
      } catch {
        unreachable.push(route)
        continue
      }
      compared += 1
      const moves = endpointDrifts(before, livePanel(payload), { ratioFactor, percentChange })
      if (moves.length > 0) drifted.push({ route, drifted: moves })
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, selected.length) }, worker))

  const ages = [
    ...ledgerAges(OPENROUTER_ENDPOINTS_LEDGER, "openrouter", today, maxAgeDays),
    ...ledgerAges(HUGGINGFACE_LEDGER, "huggingface", today, maxAgeDays),
  ]

  return {
    asOf: today,
    compared,
    unreachable: unreachable.sort(),
    drifted: drifted.sort((a, b) => a.route.localeCompare(b.route)),
    stale: ages.filter(age => age.verdict.state === "stale"),
    unknownAge: ages.filter(age => age.verdict.state === "unknown"),
    thresholds: { ratioFactor, percentChange, maxAgeDays },
  }
}

/** Human report for a workflow log or a review comment. */
export function formatEndpointAudit(report: EndpointAuditReport): string {
  const lines: string[] = [
    `endpoint audit ${report.asOf}: ${report.compared} route(s) compared, ` +
      `${report.drifted.length} with a price move past ` +
      `${report.thresholds.ratioFactor}x / ${report.thresholds.percentChange}%, ` +
      `${report.stale.length} stale (> ${report.thresholds.maxAgeDays}d), ` +
      `${report.unknownAge.length} with no date.`,
  ]
  for (const route of report.drifted) {
    lines.push(`  ${route.route}`)
    for (const move of route.drifted) {
      const detail = move.appeared
        ? "no price before, bills now"
        : `${move.ratio}x / ${move.percentChange}%`
      lines.push(
        `    ${move.tag} ${move.field}: $${move.before}/1M -> $${move.after}/1M (${detail})`,
      )
    }
  }
  for (const age of report.stale) {
    lines.push(
      `  stale ${age.source} panel ${age.route}: ${age.asOf} (${age.verdict.ageDays}d old)`,
    )
  }
  if (report.unreachable.length > 0) {
    lines.push(
      `  could not check ${report.unreachable.length} route(s): ${report.unreachable.join(", ")}`,
    )
  }
  if (report.unknownAge.length > 0) {
    lines.push(
      `  no date for ${report.unknownAge.length} route(s): ` +
        report.unknownAge.map(age => age.route).join(", "),
    )
  }
  return `${lines.join("\n")}\n`
}

/** True when the report has something to report FOR: a drift or a stale panel. */
export function endpointAuditBreached(report: EndpointAuditReport): boolean {
  return report.drifted.length > 0 || report.stale.length > 0
}
