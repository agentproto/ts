/**
 * The single source of truth for the report of a triage pass.
 *
 * Layout inside the app data directory:
 *   runs/<id>.json   one file per pass (the full report)
 *   runs/index.json  one summary line per pass, newest first
 *   waiting.json     the "waiting" list of the latest recorded pass
 *
 * Everything a screen, a workflow step or an agent shows about a pass goes
 * through this module. Dependency-free Node.
 *
 * Rules that hold everywhere below:
 * - A value that was not measured is `null`, never 0. A mailbox that was not
 *   reached is "not measured", not "a pass that found nothing".
 * - A pass left `started` for longer than `stale_after_min` is reported as
 *   `failed` when it is read. The file is not rewritten; recording a report
 *   on it still works and replaces that derived failure.
 */
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises"
import { randomBytes } from "node:crypto"
import { join } from "node:path"

export const SOURCES = ["pass", "imported"]
export const DEFAULT_STALE_AFTER_MIN = 90
export const DEFAULT_PAGE = 20
export const MAX_PAGE = 100
/** Largest report accepted, in bytes: it travels as one command-line argument, and a single argument
 * is capped at about 128 KiB on Linux, so the limit stays below that. Between this limit and
 * the cap the error below is shown; a report above the cap fails at spawn (`E2BIG`), before this check can run; stdin
 * support in the `cli` driver is the planned way past it. */
export const MAX_REPORT_BYTES = 112 * 1024
const DAY_MS = 24 * 60 * 60 * 1000

function fail(message) {
  throw new Error(`runs: ${message}`)
}

const isRecord = (v) => typeof v === "object" && v !== null && !Array.isArray(v)
const isText = (v) => typeof v === "string" && v.trim() !== ""
const isCount = (v) => Number.isInteger(v) && v >= 0
const isIso = (v) => typeof v === "string" && !Number.isNaN(Date.parse(v))
const isAbsent = (v) => v === undefined || v === null
const byNewest = (a, b) => Date.parse(b.started_at) - Date.parse(a.started_at)
const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/

/* ------------------------------------------------------------------ files */

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"))
  } catch (err) {
    if (err && err.code === "ENOENT") return undefined
    throw new Error(`runs: cannot read ${path}: ${err.message}`)
  }
}

async function writeJson(path, value) {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
  await writeFile(tmp, JSON.stringify(value, null, 2) + "\n")
  await rename(tmp, path)
}

const runsDir = (dir) => join(dir, "runs")
const runPath = (dir, id) => join(runsDir(dir), `${id}.json`)
const indexPath = (dir) => join(runsDir(dir), "index.json")
const waitingPath = (dir) => join(dir, "waiting.json")

export async function readStaleAfterMin(dir) {
  const settings = await readJson(join(dir, "settings.json"))
  const v = isRecord(settings) ? settings.stale_after_min : undefined
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_STALE_AFTER_MIN
}

export async function readRun(dir, id) {
  if (!SAFE_ID.test(String(id))) fail(`'${id}' is not a valid pass id`)
  return readJson(runPath(dir, id))
}

/* ------------------------------------------------------- derived values */

/** Status of a pass as it is read: a stale `started` pass is `failed`. */
export function effectiveStatus(run, now, staleAfterMin) {
  if (run.status !== "started") return run.status
  const started = Date.parse(run.started_at)
  return now - started > staleAfterMin * 60_000 ? "failed" : "started"
}

const sumOrNull = (values) => {
  const known = values.filter((v) => v !== null && v !== undefined)
  return known.length === 0 ? null : known.reduce((a, b) => a + b, 0)
}

/**
 * Per-pass counters. A family's `filed` counts toward "filed", and also
 * toward "marked_read" or "trashed" when its action is one of those. When at
 * least one family was measured, a counter no measured family feeds is 0;
 * when none was measured, every counter is null.
 */
export function runCounters(run) {
  const families = Array.isArray(run.families) ? run.families : []
  const measured = families.filter((f) => isCount(f.filed))
  const sumBy = (pred) => (measured.length === 0 ? null : measured.filter(pred).reduce((a, f) => a + f.filed, 0))
  return {
    filed: sumBy(() => true),
    marked_read: sumBy((f) => f.action === "mark_read"),
    trashed: sumBy((f) => f.action === "trash"),
    drafts_created: isCount(run.drafts_created) ? run.drafts_created : null,
    replies_sent: isCount(run.replies_sent) ? run.replies_sent : null,
  }
}

function truncatedFlag(families) {
  const flags = families.map((f) => f.truncated).filter((v) => typeof v === "boolean")
  return flags.length === 0 ? null : flags.includes(true)
}

function indexEntry(run) {
  const families = Array.isArray(run.families) ? run.families : []
  return {
    id: run.id,
    started_at: run.started_at,
    finished_at: run.finished_at ?? null,
    status: run.status,
    source: run.source,
    reached_mailbox: run.reached_mailbox ?? null,
    run_ref: run.run_ref ?? null,
    families: families.map((f) => f.id),
    truncated: truncatedFlag(families),
    counters: runCounters(run),
    // Per family: what was filed, left in the inbox and held by the guard. A missing count stays null.
    by_family: families.map((f) => ({
      id: f.id,
      filed: isCount(f.filed) ? f.filed : null,
      remaining: isCount(f.remaining) ? f.remaining : null,
      held_by_guard: isCount(f.held_by_guard) ? f.held_by_guard : null,
      truncated: typeof f.truncated === "boolean" ? f.truncated : null,
    })),
    undone_at: run.undone_at ?? null,
  }
}

/* ------------------------------------------------------------------ open */

export function newRunId(now = Date.now()) {
  const stamp = new Date(now).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")
  return `run-${stamp}-${randomBytes(3).toString("hex")}`
}

/** Creates the pass in the `started` state and returns it. */
export async function openRun(dir, { source = "pass", run_ref = null, now = Date.now() } = {}) {
  if (!SOURCES.includes(source)) fail(`source must be one of ${SOURCES.join(", ")}`)
  if (!isAbsent(run_ref) && !isText(run_ref)) fail("run_ref must be a non-empty string when given")
  const run = {
    id: newRunId(now),
    started_at: new Date(now).toISOString(),
    finished_at: null,
    status: "started",
    source,
    reached_mailbox: null,
    run_ref,
    families: [],
    waiting: [],
    errors: [],
    drafts_created: null,
    replies_sent: null,
  }
  await mkdir(runsDir(dir), { recursive: true })
  await writeJson(runPath(dir, run.id), run)
  await upsertIndex(dir, run)
  return run
}

/* ---------------------------------------------------------------- record */

/**
 * Snapshot, taken when the report arrives, of where a pass acted: the chosen
 * connection and mailbox and, per family, the action and the label it used.
 * An undo is built from it, never from the settings and rules of the day.
 */
async function resolveUndoTarget(dir, families) {
  const settings = await readJson(join(dir, "settings.json"))
  const rules = await readJson(join(dir, "rules.json"))
  const labelOf = new Map((isRecord(rules) && Array.isArray(rules.families) ? rules.families : []).filter(isRecord).map((f) => [f.id, isText(f.label_name) ? f.label_name : null]))
  const text = (v) => (isText(v) ? v : null)
  return {
    connection: text(isRecord(settings) ? settings.connection : null),
    mailbox: text(isRecord(settings) ? settings.mailbox : null),
    families: families.map((f) => ({ id: f.id, action: f.action, label_name: labelOf.get(f.id) ?? null })),
  }
}

const FAMILY_COUNTS = ["candidates", "filed", "remaining", "held_by_guard"]

function checkFamily(f, i) {
  const where = `families[${i}]`
  if (!isRecord(f)) fail(`${where} must be an object`)
  if (!isText(f.id)) fail(`${where}.id is required`)
  if (!isText(f.action)) fail(`${where}.action is required`)
  for (const key of FAMILY_COUNTS) {
    if (!isAbsent(f[key]) && !isCount(f[key])) fail(`${where}.${key} must be a non-negative integer or null`)
  }
  if (!isAbsent(f.truncated) && typeof f.truncated !== "boolean") fail(`${where}.truncated must be a boolean or null`)
  const mails = f.filed_mails ?? []
  if (!Array.isArray(mails)) fail(`${where}.filed_mails must be a list`)
  mails.forEach((m, j) => {
    if (!isRecord(m) || !isText(m.id) || typeof m.from !== "string" || typeof m.subject !== "string") {
      fail(`${where}.filed_mails[${j}] needs id, from and subject`)
    }
  })
}

/**
 * Minimal shape check only: the workflow's `outputSchema` is what validates
 * the agent's output in depth. Returns the normalized report.
 */
export function assertReportSize(bytes) {
  if (bytes > MAX_REPORT_BYTES) fail(`the report is ${bytes} bytes, over the ${MAX_REPORT_BYTES} byte limit: record fewer filed mails`)
}

export function normalizeReport(report) {
  if (!isRecord(report)) fail("the report must be an object")
  assertReportSize(Buffer.byteLength(JSON.stringify(report)))
  if (report.status !== "succeeded" && report.status !== "failed") fail("status must be 'succeeded' or 'failed'")
  if (typeof report.reached_mailbox !== "boolean") fail("reached_mailbox must be a boolean")
  const families = report.families ?? []
  if (!Array.isArray(families)) fail("families must be a list")
  families.forEach(checkFamily)
  if (new Set(families.map((f) => f.id.trim())).size !== families.length) fail("families lists an id twice")
  const waiting = report.waiting ?? []
  if (!Array.isArray(waiting)) fail("waiting must be a list")
  waiting.forEach((w, i) => {
    if (!isRecord(w) || typeof w.from !== "string" || typeof w.subject !== "string" || !isText(w.reason)) {
      fail(`waiting[${i}] needs from, subject and reason`)
    }
    if (!isAbsent(w.received_at) && !isIso(w.received_at)) fail(`waiting[${i}].received_at must be an ISO date`)
    if (!isAbsent(w.thread_id) && !isText(w.thread_id)) fail(`waiting[${i}].thread_id must be a non-empty string`)
  })
  const errors = report.errors ?? []
  if (!Array.isArray(errors)) fail("errors must be a list")
  errors.forEach((e, i) => {
    if (!isRecord(e) || !isText(e.message)) fail(`errors[${i}] needs a message`)
  })
  for (const key of ["drafts_created", "replies_sent"]) {
    if (!isAbsent(report[key]) && !isCount(report[key])) fail(`${key} must be a non-negative integer or null`)
  }
  if (!isAbsent(report.run_ref) && !isText(report.run_ref)) fail("run_ref must be a non-empty string")
  if (report.finished_at !== undefined && !isIso(report.finished_at)) fail("finished_at must be an ISO date")

  // A mailbox that was not reached measured nothing: every count is null.
  const reached = report.reached_mailbox
  return {
    status: report.status,
    reached_mailbox: reached,
    run_ref: report.run_ref ?? null,
    finished_at: report.finished_at ?? null,
    drafts_created: reached ? report.drafts_created ?? null : null,
    replies_sent: reached ? report.replies_sent ?? null : null,
    families: families.map((f) => ({
      id: f.id.trim(),
      action: f.action.trim(),
      candidates: reached ? f.candidates ?? null : null,
      filed: reached ? f.filed ?? null : null,
      remaining: reached ? f.remaining ?? null : null,
      held_by_guard: reached ? f.held_by_guard ?? null : null,
      truncated: reached ? f.truncated ?? null : null,
      filed_mails: reached ? (f.filed_mails ?? []).map((m) => ({ id: m.id, from: m.from, subject: m.subject })) : [],
    })),
    waiting: (reached ? waiting : []).map((w) => ({ id: isText(w.id) ? w.id : null, from: w.from, subject: w.subject, reason: w.reason.trim(), ...(isIso(w.received_at) ? { received_at: w.received_at } : {}), ...(isText(w.thread_id) ? { thread_id: w.thread_id.trim() } : {}) })),
    errors: errors.map((e) => ({
      message: e.message.trim(),
      family: isText(e.family) ? e.family.trim() : null,
      retried: e.retried === true,
    })),
  }
}

/**
 * Completes a pass. Allowed on a `started` pass (stale or not) and on a
 * `failed` one: a report that arrives late always replaces the failure.
 * A pass already `succeeded` or `undone` is refused.
 */
export async function recordRun(dir, id, report, { now = Date.now() } = {}) {
  const normalized = normalizeReport(report)
  const run = await readRun(dir, id)
  if (!run) fail(`no pass '${id}'`)
  if (run.status === "succeeded" || run.status === "undone") fail(`pass '${id}' already has a report`)
  const undo_target = await resolveUndoTarget(dir, normalized.families)
  const done = {
    ...run,
    ...normalized,
    undo_target,
    run_ref: normalized.run_ref ?? run.run_ref ?? null,
    finished_at: normalized.finished_at ?? new Date(now).toISOString(),
  }
  await writeJson(runPath(dir, id), done)
  await upsertIndex(dir, done)
  if (done.reached_mailbox === true && Array.isArray(report.waiting)) {
    await writeJson(waitingPath(dir), {
      updated_at: done.finished_at,
      run_id: done.id,
      items: done.waiting.map((w) => ({ ...w, run_id: done.id })),
    })
  }
  return done
}

/* ------------------------------------------------------------------ undo */

/**
 * Notes that a pass was undone in the mailbox: the pass file and the index get
 * `status: "undone"`, `undone_at` and the per family restored counts. Nothing
 * is erased: the families and their filed mails stay as they were reported.
 * `families` is `[{ id, restored }]`; every id must be a family of the pass.
 */
export async function recordUndo(dir, id, families, { now = Date.now() } = {}) {
  if (!Array.isArray(families) || families.length === 0) fail("families must be a non-empty list")
  const run = await readRun(dir, id)
  if (!run) fail(`no pass '${id}'`)
  if (run.status === "undone") fail(`pass '${id}' is already undone`)
  if (run.status !== "succeeded") fail(`pass '${id}' has no successful report to undo`)
  const known = new Set((run.families ?? []).map((f) => f.id))
  const restored = families.map((f, i) => {
    if (!isRecord(f) || !isText(f.id)) fail(`families[${i}].id is required`)
    if (!known.has(f.id.trim())) fail(`families[${i}] '${f.id}' is not a family of this pass`)
    if (!isAbsent(f.restored) && !isCount(f.restored)) fail(`families[${i}].restored must be a non-negative integer or null`)
    return { id: f.id.trim(), restored: f.restored ?? null }
  })
  if (new Set(restored.map((f) => f.id)).size !== restored.length) fail("families lists an id twice")
  const done = { ...run, status: "undone", undone_at: new Date(now).toISOString(), undone_families: restored }
  await writeJson(runPath(dir, id), done)
  await upsertIndex(dir, done)
  return done
}

/* ----------------------------------------------------------------- index */

async function upsertIndex(dir, run) {
  const index = (await readIndex(dir)) ?? { version: 1, runs: [] }
  const entry = indexEntry(run)
  const runs = [entry, ...index.runs.filter((r) => r.id !== run.id)]
  await writeJson(indexPath(dir), { version: 1, runs: runs.sort(byNewest) })
}

/** The index, rebuilt from the pass files when it is missing. */
export async function readIndex(dir) {
  const index = await readJson(indexPath(dir))
  if (isRecord(index) && Array.isArray(index.runs)) return index
  let names = []
  try {
    names = await readdir(runsDir(dir))
  } catch (err) {
    if (err && err.code === "ENOENT") return undefined
    throw err
  }
  const runs = []
  for (const name of names) {
    if (!name.endsWith(".json") || name === "index.json") continue
    const run = await readJson(join(runsDir(dir), name))
    if (isRecord(run) && SAFE_ID.test(String(run.id))) runs.push(indexEntry(run))
  }
  return runs.length === 0 ? undefined : { version: 1, runs: runs.sort(byNewest) }
}

/* ---------------------------------------------------------------- totals */

/** Start of the local day, of the week (Monday) and of the month. */
export function periodStarts(now) {
  const d = new Date(now)
  const day = new Date(d.getFullYear(), d.getMonth(), d.getDate())
  const week = new Date(day)
  week.setDate(day.getDate() - ((day.getDay() + 6) % 7))
  const month = new Date(d.getFullYear(), d.getMonth(), 1)
  return { day: day.getTime(), week: week.getTime(), month: month.getTime() }
}

// Undoing a pass puts filed mails back; drafts and sent replies stay what they were.
const UNDONE_ZEROED = ["filed", "marked_read", "trashed"]
const COUNTER_KEYS = ["filed", "marked_read", "trashed", "drafts_created", "replies_sent"]

/** Totals per period, from the passes started in it (an undone pass counts 0 filed, marked read and trashed). Not measured adds nothing; all unmeasured stays null. */
export function totals(entries, now) {
  return Object.fromEntries(
    Object.entries(periodStarts(now)).map(([name, from]) => {
      const inPeriod = entries.filter((e) => Date.parse(e.started_at) >= from && Date.parse(e.started_at) <= now)
      return [name, Object.fromEntries(COUNTER_KEYS.map((key) => [key, sumOrNull(inPeriod.map((e) => (e.status === "undone" && UNDONE_ZEROED.includes(key) && isCount(e.counters?.[key]) ? 0 : e.counters?.[key])))]))]
    }),
  )
}

/* ---------------------------------------------------------------- health */

export function health(entries, now, staleAfterMin) {
  const view = entries.map((e) => ({ ...e, status: effectiveStatus(e, now, staleAfterMin) }))
  const succeeded = view.filter((e) => e.status === "succeeded")
  const reported = view.filter((e) => e.finished_at !== null)
  const lastReport = reported.reduce((max, e) => Math.max(max, Date.parse(e.finished_at)), -Infinity)
  const truncated = view.filter((e) => e.truncated === true)
  return {
    last_success: succeeded.length === 0 ? null : succeeded.map((e) => e.finished_at).reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a)),
    without_report: view.filter((e) => e.status === "failed" && e.finished_at === null).map((e) => e.id),
    last_truncated: truncated.length === 0 ? null : truncated[0].id,
    last_report_at: reported.length === 0 ? null : new Date(lastReport).toISOString(),
    // No pass at all is an empty history, not a silent day.
    no_report_for_over_a_day: view.length > 0 && (reported.length === 0 || now - lastReport > DAY_MS),
  }
}

/* ------------------------------------------------------------------ list */

function parseCursor(cursor) {
  if (cursor === undefined || cursor === null || cursor === "") return 0
  const n = Number(cursor)
  if (!isCount(n)) fail("cursor must come from a previous list")
  return n
}

/**
 * Passes newest first, with the totals and the health of the whole history
 * (the filters narrow the page, not the totals).
 * Filters: `from` / `to` (ISO dates on the start time), `family` (a family
 * id the pass touched), `failed_only` (effective failures, stale ones included).
 */
export async function listRuns(dir, query = {}, { now = Date.now() } = {}) {
  const { from, to, family, failed_only = false, limit = DEFAULT_PAGE, cursor } = query
  if (from !== undefined && !isIso(from)) fail("from must be an ISO date")
  if (to !== undefined && !isIso(to)) fail("to must be an ISO date")
  if (!isCount(limit) || limit < 1 || limit > MAX_PAGE) fail(`limit must be between 1 and ${MAX_PAGE}`)
  const staleAfterMin = await readStaleAfterMin(dir)
  const entries = (await readIndex(dir))?.runs ?? []
  const view = entries.map((e) => ({ ...e, status: effectiveStatus(e, now, staleAfterMin) }))
  const matching = view.filter((e) => {
    const t = Date.parse(e.started_at)
    if (from !== undefined && t < Date.parse(from)) return false
    if (to !== undefined && t > Date.parse(to)) return false
    if (family !== undefined && !e.families.includes(family)) return false
    if (failed_only && e.status !== "failed") return false
    return true
  })
  const start = parseCursor(cursor)
  const page = matching.slice(start, start + limit)
  return {
    runs: page,
    total_matching: matching.length,
    next_cursor: start + limit < matching.length ? String(start + limit) : null,
    totals: totals(entries, now),
    health: health(entries, now, staleAfterMin),
  }
}

/** The "waiting" list of the latest recorded pass, or null when none. */
export async function readWaiting(dir) {
  return (await readJson(waitingPath(dir))) ?? null
}
