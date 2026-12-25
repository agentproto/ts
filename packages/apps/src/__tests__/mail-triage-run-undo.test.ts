/** The run.undo.record tool: notes an undone pass in its file and in the index. Runs the real script. */
import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "mail-triage")
const SCRIPT = join(APP_DIR, "scripts", "run-undo-record.mjs")
const RECORD = join(APP_DIR, "scripts", "run-record.mjs")
const OPEN = join(APP_DIR, "scripts", "run-open.mjs")
const LIST = join(APP_DIR, "scripts", "runs-list.mjs")

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mail-triage-undo-"))
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ stale_after_min: 90 }))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function node(script: string, args: string[]): { ok: boolean; out: string } {
  try {
    const out = execFileSync("node", [script, ...args], { env: { ...process.env, AGENTPROTO_APP_DATA_DIR: dir }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
    return { ok: true, out }
  } catch (err) {
    return { ok: false, out: String((err as { stderr?: unknown }).stderr) }
  }
}

const mails = [{ id: "m1", from: "news@example.com", subject: "Weekly digest" }]
const family = { id: "promotions", action: "label", candidates: 1, filed: 1, remaining: 0, held_by_guard: 0, truncated: false, filed_mails: mails }

function recordedRun(status = "succeeded"): string {
  const id = (JSON.parse(node(OPEN, []).out) as { id: string }).id
  expect(node(RECORD, [id, JSON.stringify({ status, reached_mailbox: true, families: [family] })]).ok).toBe(true)
  return id
}
const file = (id: string) => JSON.parse(readFileSync(join(dir, "runs", `${id}.json`), "utf8"))
const index = () => JSON.parse(readFileSync(join(dir, "runs", "index.json"), "utf8")).runs

describe("mailtriage.run.undo.record", () => {
  it("marks the pass undone in its file and the index, and erases nothing", () => {
    const id = recordedRun()
    const res = node(SCRIPT, [id, JSON.stringify([{ id: "promotions", restored: 1 }])])
    expect(res.ok).toBe(true)
    const saved = file(id)
    expect(saved.status).toBe("undone")
    expect(typeof saved.undone_at).toBe("string")
    expect(saved.undone_families).toEqual([{ id: "promotions", restored: 1 }])
    expect(saved.families[0].filed_mails).toEqual(mails)
    expect(index()[0]).toMatchObject({ id, status: "undone", counters: { filed: 1 } })
    expect(index()[0].undone_at).toBe(saved.undone_at)
  })

  it("refuses a second undo, a failed pass, an unknown family and a bad payload", () => {
    const id = recordedRun()
    expect(node(SCRIPT, [id, JSON.stringify([{ id: "other", restored: 1 }])]).out).toMatch(/not a family of this pass/)
    expect(node(SCRIPT, [id, "[]"]).ok).toBe(false)
    expect(node(SCRIPT, [id, "not json"]).out).toMatch(/not valid JSON/)
    expect(node(SCRIPT, [id, JSON.stringify([{ id: "promotions", restored: -1 }])]).ok).toBe(false)
    expect(node(SCRIPT, [id, JSON.stringify([{ id: "promotions", restored: null }])]).ok).toBe(true)
    expect(node(SCRIPT, [id, JSON.stringify([{ id: "promotions", restored: 1 }])]).out).toMatch(/already undone/)
    const failed = recordedRun("failed")
    expect(node(SCRIPT, [failed, JSON.stringify([{ id: "promotions", restored: 1 }])]).out).toMatch(/no successful report/)
  })

  it("snapshots the connection, mailbox and family labels when the report is recorded", () => {
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ connection: "conn-a", mailbox: "box-1" }))
    writeFileSync(join(dir, "rules.json"), JSON.stringify({ families: [{ id: "promotions", label_name: "Triage/Promotions" }] }))
    const id = recordedRun()
    writeFileSync(join(dir, "rules.json"), JSON.stringify({ families: [{ id: "promotions", label_name: "Renamed" }] }))
    expect(file(id).undo_target).toEqual({ connection: "conn-a", mailbox: "box-1", families: [{ id: "promotions", action: "label", label_name: "Triage/Promotions" }] })
  })

  it("refuses an id that is not a pass id", () => {
    expect(node(SCRIPT, ["../settings", "[{\"id\":\"a\"}]"]).ok).toBe(false)
  })

  it("lists an undone pass as undone, with the per family counts of the index", () => {
    const id = recordedRun()
    node(SCRIPT, [id, JSON.stringify([{ id: "promotions", restored: 1 }])])
    const listed = JSON.parse(node(LIST, []).out)
    expect(listed.runs[0]).toMatchObject({ id, status: "undone", by_family: [{ id: "promotions", filed: 1, remaining: 0, held_by_guard: 0, truncated: false }] })
  })

  it("leaves an undone pass out of the totals", () => {
    const kept = recordedRun()
    const undone = recordedRun()
    node(SCRIPT, [undone, JSON.stringify([{ id: "promotions", restored: 1 }])])
    const listed = JSON.parse(node(LIST, []).out)
    expect(listed.runs.map((r: { id: string }) => r.id).sort()).toEqual([kept, undone].sort())
    expect(listed.totals.month.filed).toBe(1)
    expect(listed.totals.day.filed).toBe(1)
    expect(listed.totals.day.drafts_created).toBeNull()
  })

  it("flags a history whose last report is over a day old", () => {
    const opened = JSON.parse(node(OPEN, []).out) as { id: string }
    const old = file(opened.id)
    const longAgo = new Date(Date.now() - 3 * 86_400_000).toISOString()
    writeFileSync(join(dir, "runs", `${opened.id}.json`), JSON.stringify({ ...old, started_at: longAgo, finished_at: longAgo, status: "succeeded", reached_mailbox: true }))
    writeFileSync(join(dir, "runs", "index.json"), JSON.stringify({ version: 1, runs: [{ id: opened.id, started_at: longAgo, finished_at: longAgo, status: "succeeded", families: [], truncated: null, counters: {} }] }))
    expect(JSON.parse(node(LIST, []).out).health.no_report_for_over_a_day).toBe(true)
  })
})
