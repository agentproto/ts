import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { appendRecallEvent, readRecallEvents, recallJournalPath, recallStats, type RecallEvent } from "../index.js"

const AT = "2026-11-03T09:12:00.000Z"
const served = (item: string): RecallEvent => ({ at: AT, item, event: "served", moment: "spawn" })

describe("recall journal", () => {
  let root: string
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "recall-journal-"))
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  const seed = async (text: string) => {
    await mkdir(join(root, "recall"), { recursive: true })
    await writeFile(recallJournalPath(root), text)
  }

  it("counts zero with no journal", async () => {
    expect(await recallStats(root)).toEqual({})
  })

  it("writes only the fields of the spec, one line per event", async () => {
    await appendRecallEvent(root, { ...served("mem_a"), text: "private words" } as RecallEvent)
    await appendRecallEvent(root, served("mem_a"))
    const text = await readFile(recallJournalPath(root), "utf8")
    expect(text).toBe(`${JSON.stringify(served("mem_a"))}\n`.repeat(2))
    await expect(appendRecallEvent(root, { at: AT, item: "mem_a", event: "served" })).rejects.toThrow()
  })

  it("skips invalid and truncated lines, and ends a truncated one before appending", async () => {
    await seed(
      [
        "not json",
        "[]",
        JSON.stringify({ at: AT, item: "mem_a", event: "served" }),
        JSON.stringify({ at: AT, item: "mem_a", event: "fired", moment: "outgoing" }),
        JSON.stringify({ at: "yesterday", item: "mem_a", event: "retired" }),
        JSON.stringify({ ...served("mem_a"), unknown: 1 }),
        `{"at":"${AT}","item":"mem_a","ev`,
      ].join("\n"),
    )
    await appendRecallEvent(root, served("mem_a"))
    expect(await readRecallEvents(root)).toHaveLength(2)
    expect((await recallStats(root)).mem_a).toEqual({ served: 2, fired: 0, reminded: 0 })
  })

  it("reads fired and reminded, counting one reminded per item and ref", async () => {
    const lines = [
      { at: AT, item: "mem_a", event: "fired", moment: "outgoing", mode: "shadow" },
      { at: AT, item: "mem_a", event: "reminded", ref: "msg_1" },
      { at: AT, item: "mem_a", event: "reminded", ref: "msg_1" },
      { at: "2026-11-04T00:00:00.000Z", item: "mem_a", event: "reminded" },
      { at: AT, item: "mem_b", event: "reminded", ref: "msg_1" },
    ]
    await seed(lines.map((l) => JSON.stringify(l)).join("\n") + "\n")
    expect(await recallStats(root, "mem_a")).toEqual({
      mem_a: { served: 0, fired: 1, reminded: 2, lastRemindedAt: "2026-11-04T00:00:00.000Z" },
    })
    expect((await recallStats(root)).mem_b!.reminded).toBe(1)
  })

  it("keeps every line of concurrent appends in one process", async () => {
    await Promise.all(Array.from({ length: 100 }, (_, i) => appendRecallEvent(root, served(`mem_${i}`))))
    expect(await readRecallEvents(root)).toHaveLength(100)
  })

  it("keeps every line of two processes appending", async () => {
    await mkdir(join(root, "recall"), { recursive: true })
    const script = `const fs=require("node:fs");for(let i=0;i<300;i++)fs.appendFileSync(process.argv[1],JSON.stringify({at:"${AT}",item:"mem_child",event:"retired"})+"\\n")`
    const child = promisify(execFile)(process.execPath, ["-e", script, recallJournalPath(root)])
    const own = async () => {
      for (let i = 0; i < 300; i++) await appendRecallEvent(root, served("mem_own"))
    }
    await Promise.all([child, own()])
    const events = await readRecallEvents(root)
    expect(events.filter((e) => e.item === "mem_child")).toHaveLength(300)
    expect(events.filter((e) => e.item === "mem_own")).toHaveLength(300)
  })
})
