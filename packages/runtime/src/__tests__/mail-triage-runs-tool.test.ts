/**
 * Runs the real `mailtriage.run.open`, `run.record` and `run.list` bundled
 * tools through `runBundledAppTool`, the path the gateway uses for an
 * installed app's own tools, on a temporary data dir seeded from the app's
 * starting data.
 */

import { describe, it, expect, afterEach } from "vitest"
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { runBundledAppTool } from "../apps/bundled-tool.js"

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "apps", "mail-triage")
const ctx = { appId: "@agentproto/mail-triage" }
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function seededDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "mail-triage-data-"))
  dirs.push(dir)
  cpSync(join(APP_DIR, ".agentproto", "seed"), dir, { recursive: true })
  return dir
}

const call = async (name: string, args: Record<string, unknown>, dir: string) => {
  const res = await runBundledAppTool(APP_DIR, name, args, dir, undefined, undefined, ctx)
  expect(res.found).toBe(true)
  return (res as { output: any }).output
}

describe("mailtriage.run.* through runBundledAppTool", () => {
  it("opens a pass, records its report, and lists it", async () => {
    const dir = seededDataDir()
    const opened = await call("mailtriage.run.open", { run_ref: "exec-1" }, dir)
    expect(opened).toMatchObject({ status: "started", source: "pass" })
    expect(existsSync(join(dir, "runs", `${opened.id}.json`))).toBe(true)

    const recorded = await call(
      "mailtriage.run.record",
      {
        run_id: opened.id,
        report: {
          status: "succeeded",
          reached_mailbox: true,
          families: [
            {
              id: "promotions",
              action: "label",
              candidates: 3,
              filed: 3,
              remaining: 0,
              held_by_guard: 0,
              truncated: false,
              filed_mails: [{ id: "m1", from: "news@example.com", subject: "Offer" }],
            },
          ],
          waiting: [{ from: "a@example.org", subject: "Question", reason: "needs a human" }],
        },
      },
      dir,
    )
    expect(recorded).toMatchObject({ id: opened.id, status: "succeeded", reached_mailbox: true })
    expect(JSON.parse(readFileSync(join(dir, "waiting.json"), "utf8")).items).toHaveLength(1)

    const listed = await call("mailtriage.run.list", { family: "promotions", limit: 5 }, dir)
    expect(listed.runs.map((r: { id: string; status: string }) => [r.id, r.status])).toEqual([[opened.id, "succeeded"]])
    expect(listed.runs[0].run_ref).toBe("exec-1")
    expect(listed.totals.day.filed).toBe(3)
    expect(listed.health.last_success).not.toBeNull()
    expect((await call("mailtriage.run.list", { failed_only: true }, dir)).runs).toEqual([])
  })

  it("refuses an invalid report and leaves the pass started", async () => {
    const dir = seededDataDir()
    const opened = await call("mailtriage.run.open", {}, dir)
    await expect(
      runBundledAppTool(APP_DIR, "mailtriage.run.record", { run_id: opened.id, report: { status: "done" } }, dir, undefined, undefined, ctx),
    ).rejects.toThrow()
    expect((await call("mailtriage.run.list", {}, dir)).runs[0].status).toBe("started")
  })

  const sizedReport = (count: number) => {
    const mails = Array.from({ length: count }, (_, i) => ({ id: `m${i}`, from: "news@example.com", subject: "x".repeat(100) }))
    return { status: "succeeded", reached_mailbox: true, families: [{ id: "a", action: "label", filed: count, filed_mails: mails }] }
  }

  it("accepts a report just under the size limit", async () => {
    const dir = seededDataDir()
    const opened = await call("mailtriage.run.open", {}, dir)
    const report = sizedReport(700)
    const bytes = Buffer.byteLength(JSON.stringify(report))
    expect(bytes).toBeGreaterThan(100 * 1024)
    expect(bytes).toBeLessThan(112 * 1024)
    expect(await call("mailtriage.run.record", { run_id: opened.id, report }, dir)).toMatchObject({ status: "succeeded" })
  })

  it("refuses a report over the size limit with a clear message", async () => {
    const dir = seededDataDir()
    const opened = await call("mailtriage.run.open", {}, dir)
    // Over the limit, and safely under the 128 KiB per-argument cap of Linux (131072 bytes), so the script is reached on every platform.
    const report = sizedReport(760)
    const bytes = Buffer.byteLength(JSON.stringify(report))
    expect(bytes).toBeGreaterThan(112 * 1024)
    expect(bytes).toBeLessThan(125 * 1024)
    await expect(
      runBundledAppTool(APP_DIR, "mailtriage.run.record", { run_id: opened.id, report }, dir, undefined, undefined, ctx),
    ).rejects.toThrow(/114688 byte limit.*fewer filed mails/)
    expect((await call("mailtriage.run.list", {}, dir)).runs[0].status).toBe("started")
  })
})
