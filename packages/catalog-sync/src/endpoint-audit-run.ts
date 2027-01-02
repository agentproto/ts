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

/** A `fetched-at` ledger the age half reads, and what its absence means. */
interface LedgerSpec {
  id: string
  source: EndpointAuditRouteAge["source"]
  /**
   * True when this audit OWNS the ledger, i.e. it stamps the panels compared
   * here: absent, the age half simply did not run, so the run is incomplete.
   * False for a per-host ledger produced by another sync: it dates rows that
   * also reach `endpoints[]`, so it is read when present, but a checkout
   * without it must still be able to report a clean run — a job that can never
   * exit 0 stops being a signal.
   */
  required: boolean
}

const LEDGERS: readonly LedgerSpec[] = [
  { id: OPENROUTER_ENDPOINTS_LEDGER, source: "openrouter", required: true },
  { id: HUGGINGFACE_LEDGER, source: "huggingface", required: false },
]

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
  /** Root holding `snapshots/` and `ledger/`; injected for tests, defaults to
   *  this package. */
  catalogDir?: string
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

/** A route that could not be compared at all. Never silently clean: a check
 *  that read nothing is reported here, not counted in `compared`. */
export interface EndpointAuditRouteUncheckable {
  route: string
  /**
   * `no-published-hosts`: the committed panel carries no host with both prices,
   * so there is nothing to compare against. `no-readable-hosts`: the live
   * response answered, but carried nothing this code can read (unexpected
   * shape, empty list, rows without prices).
   */
  reason: "no-published-hosts" | "no-readable-hosts"
  /** Host rows on the unreadable side, so the size of the blind spot is visible. */
  rows: number
}

/** A route compared on the rows that were readable, with the rest unread: the
 *  verdict covers `readable` hosts only, and says so. */
export interface EndpointAuditRoutePartial {
  route: string
  readable: number
  unreadable: number
}

/** An age ledger that could not be opened: the age half of the audit is a
 *  no-op for it, so it is reported instead of contributing zero verdicts. */
export interface EndpointAuditAgeGap {
  source: EndpointAuditRouteAge["source"]
  ledger: string
  reason: "ledger-missing"
  /** False for a ledger that belongs to another sync: reported, not fatal. */
  required: boolean
}

export interface EndpointAuditReport {
  asOf: string
  /** Routes whose whole live panel was read and compared. */
  compared: number
  /** Routes the router could not answer for. */
  unreachable: string[]
  /** Routes where nothing was comparable, on either side. */
  uncheckable: EndpointAuditRouteUncheckable[]
  /** Routes compared on part of their rows only. */
  partial: EndpointAuditRoutePartial[]
  /** Age ledgers that could not be read: age unverified, never assumed fresh. */
  ageGaps: EndpointAuditAgeGap[]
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

/**
 * Rows of one model's panel as rate rows, keyed by tag, with the number of rows
 * the panel actually carried — the gap between the two is what turns a partial
 * read into an honest answer instead of a silent one.
 */
function readPanel(rows: unknown): { rows: number; rates: EndpointRate[] } {
  if (!Array.isArray(rows)) return { rows: 0, rates: [] }
  const rates: EndpointRate[] = []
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
    rates.push({ tag, inputPer1M, outputPer1M })
  }
  return { rows: rows.length, rates }
}

/** The same rows from a live `/endpoints` response. */
function livePanel(payload: unknown): { rows: number; rates: EndpointRate[] } {
  const data = (payload as { data?: { endpoints?: unknown } } | undefined)?.data?.endpoints
  return readPanel(data)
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

/**
 * Age verdicts for every route of a `fetched-at` ledger, or a gap when the
 * ledger cannot be opened. A missing ledger must not read as "no old panels":
 * it means the age half of the audit did not run.
 */
function ledgerAges(
  spec: LedgerSpec,
  today: string,
  maxAgeDays: number,
  catalogDir: string,
): { ages: EndpointAuditRouteAge[]; gap?: EndpointAuditAgeGap } {
  const { id, source, required } = spec
  const relPath = `ledger/${id}.json`
  const ledger = readJson(join(catalogDir, "ledger", `${id}.json`))
  if (!ledger || typeof ledger !== "object") {
    return { ages: [], gap: { source, ledger: relPath, reason: "ledger-missing", required } }
  }
  const out: EndpointAuditRouteAge[] = []
  for (const [route, entry] of Object.entries(ledger as Record<string, unknown>)) {
    const asOf =
      entry && typeof entry === "object" && typeof (entry as { fetchedAt?: unknown }).fetchedAt === "string"
        ? (entry as { fetchedAt: string }).fetchedAt
        : null
    out.push({ source, route, asOf, verdict: endpointPanelAge(asOf, today, maxAgeDays) })
  }
  return { ages: out.sort((a, b) => a.route.localeCompare(b.route)) }
}

/**
 * Run the audit. Never throws for a route it could not read: an outage is
 * `unreachable`, an unusable answer is `uncheckable`, a half-read panel is
 * `partial` — because "we could not check" must not read as "the published
 * price is right".
 */
export async function runEndpointAudit(
  options: EndpointAuditOptions = {},
): Promise<EndpointAuditReport> {
  const today = options.today ?? todayIso()
  const ratioFactor = options.ratioFactor ?? DEFAULT_DRIFT_RATIO_FACTOR
  const percentChange = options.percentChange ?? DEFAULT_DRIFT_PERCENT_CHANGE
  const maxAgeDays = options.maxAgeDays ?? DEFAULT_MAX_AGE_DAYS
  const fetchJson = options.fetchJson ?? defaultFetchJson
  const catalogDir = options.catalogDir ?? catalogSyncDir()

  const snapshot = readJson(
    join(catalogDir, "snapshots", `${ENDPOINTS_SNAPSHOT_ID}.json`),
  ) as { endpoints?: Record<string, unknown> } | undefined
  const routes = Object.keys(snapshot?.endpoints ?? {}).sort()
  const selected = options.limit && options.limit > 0 ? routes.slice(0, options.limit) : routes

  const drifted: EndpointAuditRouteDrift[] = []
  const unreachable: string[] = []
  const uncheckable: EndpointAuditRouteUncheckable[] = []
  const partial: EndpointAuditRoutePartial[] = []
  let compared = 0
  let cursor = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor++
      const route = selected[index]
      if (route === undefined) return
      const before = readPanel(snapshot?.endpoints?.[route])
      if (before.rates.length === 0) {
        // We published no priced host for this route, so there is no baseline:
        // comparing would silently pass whatever the live panel says.
        uncheckable.push({ route, reason: "no-published-hosts", rows: before.rows })
        continue
      }
      let payload: unknown
      try {
        payload = await fetchJson(OPENROUTER_ENDPOINTS_URL.replace("{id}", route))
      } catch {
        unreachable.push(route)
        continue
      }
      const after = livePanel(payload)
      if (after.rates.length === 0) {
        // A 200 that parses to nothing readable is the dangerous case: it used
        // to count as compared-and-clean.
        uncheckable.push({ route, reason: "no-readable-hosts", rows: after.rows })
        continue
      }
      compared += 1
      if (after.rates.length < after.rows) {
        partial.push({
          route,
          readable: after.rates.length,
          unreadable: after.rows - after.rates.length,
        })
      }
      const moves = endpointDrifts(before.rates, after.rates, { ratioFactor, percentChange })
      if (moves.length > 0) drifted.push({ route, drifted: moves })
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, selected.length) }, worker))

  const ages: EndpointAuditRouteAge[] = []
  const ageGaps: EndpointAuditAgeGap[] = []
  for (const spec of LEDGERS) {
    const read = ledgerAges(spec, today, maxAgeDays, catalogDir)
    ages.push(...read.ages)
    if (read.gap) ageGaps.push(read.gap)
  }

  return {
    asOf: today,
    compared,
    unreachable: unreachable.sort(),
    uncheckable: uncheckable.sort((a, b) => a.route.localeCompare(b.route)),
    partial: partial.sort((a, b) => a.route.localeCompare(b.route)),
    ageGaps: ageGaps.sort((a, b) => a.ledger.localeCompare(b.ledger)),
    drifted: drifted.sort((a, b) => a.route.localeCompare(b.route)),
    stale: ages.filter(age => age.verdict.state === "stale"),
    unknownAge: ages.filter(age => age.verdict.state === "unknown"),
    thresholds: { ratioFactor, percentChange, maxAgeDays },
  }
}

/**
 * Process exit code for a report.
 *
 *   0  checked, and every rule is inside its threshold.
 *   1  a price moved past the thresholds, or a panel is too old: act.
 *   2  the check itself was incomplete (a route, or the ledger this audit owns,
 *      could not be read).
 *
 * 2 is deliberately distinct: a scheduled job must not report green on a run
 * that proved nothing, nor page someone for a price move it never saw. A gap in
 * another sync's ledger is reported but does not set it: that ledger only adds
 * dates when it is there.
 */
export function endpointAuditExitCode(report: EndpointAuditReport): 0 | 1 | 2 {
  if (endpointAuditBreached(report)) return 1
  const incomplete =
    report.unreachable.length > 0 ||
    report.uncheckable.length > 0 ||
    report.partial.length > 0 ||
    report.ageGaps.some(gap => gap.required)
  return incomplete ? 2 : 0
}

/** Human report for a workflow log or a review comment. */
export function formatEndpointAudit(report: EndpointAuditReport): string {
  const lines: string[] = [
    `endpoint audit ${report.asOf}: ${report.compared} route(s) compared, ` +
      `${report.drifted.length} with a price move past ` +
      `${report.thresholds.ratioFactor}x / ${report.thresholds.percentChange}%, ` +
      `${report.stale.length} stale (> ${report.thresholds.maxAgeDays}d), ` +
      `${report.unknownAge.length} with no date, ` +
      `${report.uncheckable.length} not checkable, ${report.partial.length} partly checked, ` +
      `${report.ageGaps.length} age ledger(s) missing.`,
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
  for (const row of report.uncheckable) {
    const detail =
      row.reason === "no-published-hosts"
        ? "we published no priced host for it"
        : `its live panel carried ${row.rows} unreadable row(s)`
    lines.push(`  not checkable ${row.route}: ${detail}`)
  }
  for (const row of report.partial) {
    lines.push(
      `  partly checked ${row.route}: ${row.readable} row(s) compared, ` +
        `${row.unreadable} unreadable`,
    )
  }
  for (const gap of report.ageGaps) {
    lines.push(
      `  age not verified for ${gap.source}: ${gap.ledger} is missing` +
        (gap.required ? "" : " (another sync's ledger: ages apply only when present)"),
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
