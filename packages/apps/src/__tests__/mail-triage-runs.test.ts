/**
 * The report of a triage pass: schema, index, totals, health and the
 * stale-start rule. Runs the real `lib/runs.mjs` on a temporary data dir.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
// @ts-expect-error plain .mjs module, no declaration file
import * as runs from "../../mail-triage/lib/runs.mjs"

const R = runs as {
  openRun(dir: string, o?: Record<string, unknown>): Promise<{ id: string; status: string; started_at: string }>
  recordRun(dir: string, id: string, report: unknown, o?: Record<string, unknown>): Promise<{ id: string; status: string }>
  listRuns(dir: string, q?: Record<string, unknown>, o?: Record<string, unknown>): Promise<{
    runs: Array<{ id: string; status: string; truncated: boolean | null; counters: Record<string, number | null> }>
    total_matching: number
    next_cursor: string | null
    totals: Record<"day" | "week" | "month", Record<string, number | null>>
    health: { last_success: string | null; without_report: string[]; last_truncated: string | null; no_report_for_over_a_day: boolean }
  }>
  readWaiting(dir: string): Promise<{ run_id: string; items: Array<{ reason: string }> } | null>
}

const NOW = new Date(2026, 11, 16, 12, 0, 0).getTime() // a Wednesday, local noon
const MIN = 60_000
let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mail-triage-runs-"))
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ stale_after_min: 90 }))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const family = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  action: "label",
  candidates: 12,
  filed: 10,
  remaining: 2,
  held_by_guard: 1,
  truncated: false,
  filed_mails: [{ id: "m1", from: "news@example.com", subject: "Weekly digest" }],
  ...over,
})
const report = (over: Record<string, unknown> = {}) => ({ status: "succeeded", reached_mailbox: true, families: [family("promotions")], ...over })

async function pass(at: number, rep: unknown = report()) {
  const run = await R.openRun(dir, { now: at })
  await R.recordRun(dir, run.id, rep, { now: at + 5 * MIN })
  return run.id
}

describe("recording a pass", () => {
  it("accepts a valid report and keeps the filed mails", async () => {
    const run = await R.openRun(dir, { now: NOW })
    expect(run.status).toBe("started")
    const done = await R.recordRun(dir, run.id, report(), { now: NOW + MIN })
    expect(done.status).toBe("succeeded")
    const saved = JSON.parse(readFileSync(join(dir, "runs", `${run.id}.json`), "utf8"))
    expect(saved.families[0].filed_mails).toEqual([{ id: "m1", from: "news@example.com", subject: "Weekly digest" }])
    expect(saved.source).toBe("pass")
  })

  it.each([
    ["an unknown status", { status: "done" }],
    ["a missing mailbox flag", { reached_mailbox: undefined }],
    ["a negative count", { families: [family("a", { filed: -1 })] }],
    ["a family without an action", { families: [{ id: "a" }] }],
    ["a mail without a subject", { families: [family("a", { filed_mails: [{ id: "x", from: "a@example.com" }] })] }],
    ["a waiting entry without a reason", { waiting: [{ from: "a@example.com", subject: "s" }] }],
    ["the same family twice", { families: [family("a"), family("a")] }],
    ["the same family twice once trimmed", { families: [family("a"), family(" a ")] }],
  ])("refuses %s", async (_name, over) => {
    const run = await R.openRun(dir, { now: NOW })
    await expect(R.recordRun(dir, run.id, report(over))).rejects.toThrow(/runs:/)
    expect((await R.listRuns(dir, {}, { now: NOW })).runs[0]!.status).toBe("started")
  })

  it("refuses a report over the size limit with a clear message", async () => {
    const run = await R.openRun(dir, { now: NOW })
    const mails = Array.from({ length: 6000 }, (_, i) => ({ id: `m${i}`, from: "news@example.com", subject: "x".repeat(100) }))
    await expect(R.recordRun(dir, run.id, report({ families: [family("a", { filed_mails: mails })] }))).rejects.toThrow(/over the 114688 byte limit.*fewer filed mails/)
  })

  it("refuses an unknown pass, an unsafe id and a second report", async () => {
    await expect(R.recordRun(dir, "run-nope", report())).rejects.toThrow(/no pass/)
    await expect(R.recordRun(dir, "../x", report())).rejects.toThrow(/valid pass id/)
    const id = await pass(NOW)
    await expect(R.recordRun(dir, id, report())).rejects.toThrow(/already has a report/)
  })

  it("keeps the arrival date of a waiting mail, and refuses a bad one", async () => {
    await pass(NOW, report({ waiting: [{ from: "a@example.com", subject: "Quote", reason: "needs a human", received_at: "2026-12-20T08:00:00.000Z", thread_id: "t-9" }] }))
    expect((await R.readWaiting(dir))!.items[0]).toMatchObject({ received_at: "2026-12-20T08:00:00.000Z", thread_id: "t-9" })
    await expect(pass(NOW, report({ waiting: [{ from: "a@example.com", subject: "s", reason: "r", thread_id: "" }] }))).rejects.toThrow(/thread_id/)
    await expect(pass(NOW, report({ waiting: [{ from: "a@example.com", subject: "s", reason: "r", received_at: "not a date" }] }))).rejects.toThrow(/received_at/)
  })

  it("keeps the waiting list of the latest recorded pass", async () => {
    await pass(NOW - 2 * MIN, report({ waiting: [{ from: "a@example.com", subject: "Quote", reason: "needs a human" }] }))
    expect((await R.readWaiting(dir))!.items.map(i => i.reason)).toEqual(["needs a human"])
    await pass(NOW, report({ reached_mailbox: false, status: "failed", waiting: [] }))
    expect((await R.readWaiting(dir))!.items).toHaveLength(1)
    await pass(NOW + MIN, report({ waiting: [] }))
    expect((await R.readWaiting(dir))!.items).toHaveLength(0)
  })
})

describe("totals and health", () => {
  it("totals equal the sum of the passes", async () => {
    await pass(NOW - 3 * MIN, report({ families: [family("promotions", { filed: 10 }), family("social", { filed: 5 })] }))
    await pass(NOW - 2 * MIN, report({ families: [family("promotions", { filed: 7 })] }))
    const { totals, runs: rows } = await R.listRuns(dir, {}, { now: NOW })
    expect(rows.map(r => r.counters.filed)).toEqual([7, 15])
    expect(totals.day.filed).toBe(22)
    expect(totals.week.filed).toBe(22)
    expect(totals.month.filed).toBe(22)
  })

  it("splits day, week and month by the start time", async () => {
    const dayMs = 24 * 60 * MIN
    await pass(NOW - 3 * dayMs, report({ families: [family("a", { filed: 4 })] })) // Sunday: last week, same month
    await pass(NOW - 10 * dayMs, report({ families: [family("a", { filed: 8 })] })) // Dec 6
    await pass(NOW - 20 * dayMs, report({ families: [family("a", { filed: 100 })] })) // Nov 26
    await pass(NOW - MIN, report({ families: [family("a", { filed: 1 })] }))
    const { totals } = await R.listRuns(dir, {}, { now: NOW })
    expect([totals.day.filed, totals.week.filed, totals.month.filed]).toEqual([1, 1, 13])
  })

  it("reads trash and read as 0 when no family does either, and counts them when one does", async () => {
    await pass(NOW - 3 * MIN)
    let { totals } = await R.listRuns(dir, {}, { now: NOW })
    expect(totals.day.trashed).toBe(0)
    expect(totals.day.marked_read).toBe(0)
    await pass(NOW - 2 * MIN, report({ families: [family("a", { action: "trash", filed: 3 }), family("b", { action: "mark_read", filed: 2 })] }))
    ;({ totals } = await R.listRuns(dir, {}, { now: NOW }))
    expect([totals.day.filed, totals.day.trashed, totals.day.marked_read]).toEqual([15, 3, 2])
  })

  it("keeps null for what was not measured", async () => {
    await pass(NOW - 2 * MIN, report({ families: [family("a", { filed: null, candidates: null })] }))
    const { totals, runs: rows } = await R.listRuns(dir, {}, { now: NOW })
    expect(rows[0]!.counters).toEqual({ filed: null, marked_read: null, trashed: null, drafts_created: null, replies_sent: null })
    expect(totals.day.filed).toBeNull()
    expect(totals.day.drafts_created).toBeNull()
    await pass(NOW - MIN, report({ drafts_created: 2, replies_sent: 0 }))
    expect((await R.listRuns(dir, {}, { now: NOW })).totals.day).toMatchObject({ drafts_created: 2, replies_sent: 0 })
  })

  it("does not mistake an unreached mailbox for a pass that found nothing", async () => {
    const id = await pass(NOW - MIN, report({ status: "failed", reached_mailbox: false, families: [family("a", { filed: 9 })] }))
    const saved = JSON.parse(readFileSync(join(dir, "runs", `${id}.json`), "utf8"))
    expect(saved.families[0]).toMatchObject({ candidates: null, filed: null, filed_mails: [] })
    const { runs: rows, totals } = await R.listRuns(dir, {}, { now: NOW })
    expect(rows[0]!.counters.filed).toBeNull()
    expect(totals.day.filed).toBeNull()
    const zero = await pass(NOW, report({ families: [family("a", { filed: 0, candidates: 0, remaining: 0, filed_mails: [] })] }))
    expect((await R.listRuns(dir, { limit: 1 }, { now: NOW + MIN })).runs[0]).toMatchObject({ id: zero, counters: { filed: 0 } })
  })

  it("keeps drafts and replies null when the mailbox was not reached", async () => {
    const id = await pass(NOW - MIN, report({ status: "failed", reached_mailbox: false, drafts_created: 4, replies_sent: 2, waiting: [{ from: "a@example.com", subject: "s", reason: "r" }] }))
    const saved = JSON.parse(readFileSync(join(dir, "runs", `${id}.json`), "utf8"))
    expect(saved).toMatchObject({ drafts_created: null, replies_sent: null, waiting: [] })
    expect((await R.listRuns(dir, {}, { now: NOW })).totals.day).toMatchObject({ drafts_created: null, replies_sent: null })
  })

  it("does not call an unmeasured pass not truncated", async () => {
    await pass(NOW - MIN, report({ status: "failed", reached_mailbox: false }))
    expect((await R.listRuns(dir, {}, { now: NOW })).runs[0]!.truncated).toBeNull()
  })

  it("dates the last success by the latest finish", async () => {
    const a = await R.openRun(dir, { now: NOW - 30 * MIN })
    const b = await R.openRun(dir, { now: NOW - 20 * MIN })
    await R.recordRun(dir, b.id, report(), { now: NOW - 15 * MIN })
    await R.recordRun(dir, a.id, report(), { now: NOW - 5 * MIN })
    const { health } = await R.listRuns(dir, {}, { now: NOW })
    expect(health.last_success).toBe(new Date(NOW - 5 * MIN).toISOString())
  })

  it("flags a truncated pass", async () => {
    const id = await pass(NOW - MIN, report({ families: [family("a", { truncated: true, remaining: 40 })] }))
    const { health, runs: rows } = await R.listRuns(dir, {}, { now: NOW })
    expect(rows[0]!.truncated).toBe(true)
    expect(health.last_truncated).toBe(id)
  })

  it("reports no report for over a day only when the history says so", async () => {
    expect((await R.listRuns(dir, {}, { now: NOW })).health.no_report_for_over_a_day).toBe(false)
    await pass(NOW - 30 * 60 * MIN)
    const { health } = await R.listRuns(dir, {}, { now: NOW })
    expect(health.no_report_for_over_a_day).toBe(true)
    expect(health.last_success).not.toBeNull()
    await pass(NOW - MIN)
    expect((await R.listRuns(dir, {}, { now: NOW })).health.no_report_for_over_a_day).toBe(false)
  })
})

describe("a pass that never reported", () => {
  it("reads as failed past the threshold without rewriting its file", async () => {
    const run = await R.openRun(dir, { now: NOW - 100 * MIN })
    const file = join(dir, "runs", `${run.id}.json`)
    const before = readFileSync(file, "utf8")
    const { runs: rows, health } = await R.listRuns(dir, {}, { now: NOW })
    expect(rows[0]!.status).toBe("failed")
    expect(health.without_report).toEqual([run.id])
    expect(readFileSync(file, "utf8")).toBe(before)
    expect(JSON.parse(before).status).toBe("started")
  })

  it("stays started before the threshold, and follows stale_after_min", async () => {
    const run = await R.openRun(dir, { now: NOW - 60 * MIN })
    expect((await R.listRuns(dir, {}, { now: NOW })).runs[0]!.status).toBe("started")
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ stale_after_min: 30 }))
    expect((await R.listRuns(dir, {}, { now: NOW })).runs[0]!.status).toBe("failed")
    expect(run.id).toBeTruthy()
  })

  it("is made to succeed by a later record", async () => {
    const run = await R.openRun(dir, { now: NOW - 100 * MIN })
    expect((await R.listRuns(dir, {}, { now: NOW })).runs[0]!.status).toBe("failed")
    await R.recordRun(dir, run.id, report(), { now: NOW })
    const { runs: rows, health } = await R.listRuns(dir, {}, { now: NOW })
    expect(rows[0]!.status).toBe("succeeded")
    expect(health.without_report).toEqual([])
  })

  it("replaces a recorded failure too", async () => {
    const run = await R.openRun(dir, { now: NOW - MIN })
    await R.recordRun(dir, run.id, report({ status: "failed", reached_mailbox: false, families: [] }), { now: NOW })
    await R.recordRun(dir, run.id, report(), { now: NOW + MIN })
    expect((await R.listRuns(dir, {}, { now: NOW + MIN })).runs[0]!.status).toBe("succeeded")
  })
})

describe("listing", () => {
  it("filters by period, family and failures, and paginates", async () => {
    const dayMs = 24 * 60 * MIN
    const a = await pass(NOW - 5 * dayMs, report({ families: [family("social")] }))
    const b = await pass(NOW - 2 * dayMs, report({ families: [family("promotions")] }))
    const f = await pass(NOW - dayMs, report({ status: "failed", reached_mailbox: false, families: [] }))
    const c = await pass(NOW - MIN, report({ families: [family("promotions"), family("social")] }))
    const ids = async (q: Record<string, unknown>) => (await R.listRuns(dir, q, { now: NOW })).runs.map(r => r.id)

    expect(await ids({})).toEqual([c, f, b, a])
    expect(await ids({ family: "social" })).toEqual([c, a])
    expect(await ids({ failed_only: true })).toEqual([f])
    expect(await ids({ from: new Date(NOW - 3 * dayMs).toISOString() })).toEqual([c, f, b])
    expect(await ids({ from: new Date(NOW - 3 * dayMs).toISOString(), to: new Date(NOW - dayMs).toISOString() })).toEqual([f, b])

    const first = await R.listRuns(dir, { limit: 3 }, { now: NOW })
    expect(first.next_cursor).toBe("3")
    expect(first.total_matching).toBe(4)
    const second = await R.listRuns(dir, { limit: 3, cursor: first.next_cursor }, { now: NOW })
    expect(second.runs.map(r => r.id)).toEqual([a])
    expect(second.next_cursor).toBeNull()
    // Filters narrow the page, not the totals.
    expect((await R.listRuns(dir, { family: "social" }, { now: NOW })).totals.month.filed).toBe(
      (await R.listRuns(dir, {}, { now: NOW })).totals.month.filed,
    )
  })

  it("refuses a bad filter", async () => {
    await expect(R.listRuns(dir, { limit: 0 })).rejects.toThrow(/limit/)
    await expect(R.listRuns(dir, { from: "yesterday-ish" })).rejects.toThrow(/from/)
  })

  it("returns an empty history, and rebuilds a missing index", async () => {
    expect((await R.listRuns(dir, {}, { now: NOW })).runs).toEqual([])
    const id = await pass(NOW - MIN)
    rmSync(join(dir, "runs", "index.json"))
    expect((await R.listRuns(dir, {}, { now: NOW })).runs.map(r => r.id)).toEqual([id])
    expect(existsSync(join(dir, "runs", "index.json"))).toBe(false) // read-only: rebuilt in memory
  })
})

describe("the packaged files", () => {
  it("carry no address other than example.com", () => {
    const here = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "mail-triage")
    const text = readFileSync(join(here, "lib", "runs.mjs"), "utf8")
    expect(text.match(/[\w.+-]+@[\w-]+\.[\w.]+/g) ?? []).toEqual([])
  })
})
