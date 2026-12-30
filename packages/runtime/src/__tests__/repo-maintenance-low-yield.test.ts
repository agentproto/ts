/** The maintain report says why worktrees are held, and flags a pass that removes almost nothing. */
import { describe, expect, it } from "vitest"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const ENTRY = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../apps/repo-maintenance/.agentproto/workflows/maintain/entry.mjs",
)
interface Summary {
  total: number
  byClass: Record<string, number>
  holdReasons: Record<string, number>
}
const { summarizeWorktreePlan, lowYieldLine } = (await import(pathToFileURL(ENTRY).href)) as {
  summarizeWorktreePlan: (plan: unknown) => Summary
  lowYieldLine: (summary: Summary, outcomes: Array<{ result: string }>) => string | null
}

const held = (n: number, holdReason?: string) => Array.from({ length: n }, () => ({ class: "hold", ...(holdReason ? { holdReason } : {}) }))
const removed = (n: number) => Array.from({ length: n }, () => ({ result: "reclaimed" }))

describe("maintain report: worktree yield", () => {
  it("counts holds by reason", () => {
    const s = summarizeWorktreePlan({ plan: [...held(3, "recent-activity"), ...held(2), { class: "reclaim" }] })
    expect(s.holdReasons).toEqual({ "recent-activity": 3, "not-merged-or-dirty": 2 })
  })

  it("names the ordinary holds when the engine explains them", () => {
    const s = summarizeWorktreePlan({ plan: [{ class: "hold", heldBecause: "open-pr" }, { class: "hold", holdReason: "locked", heldBecause: "locked" }] })
    expect(s.holdReasons).toEqual({ "open-pr": 1, locked: 1 })
  })

  it("flags a large pool that lost almost nothing, naming the main hold reason", () => {
    const s = summarizeWorktreePlan({ plan: [...held(200, "recent-activity"), ...held(50)] })
    expect(lowYieldLine(s, removed(3))).toMatch(/LOW YIELD.*3 of 250.*recent-activity.*200/)
  })

  it("stays quiet on a small pool or a useful pass", () => {
    expect(lowYieldLine(summarizeWorktreePlan({ plan: held(20) }), [])).toBeNull()
    expect(lowYieldLine(summarizeWorktreePlan({ plan: held(100) }), removed(30))).toBeNull()
  })
})
