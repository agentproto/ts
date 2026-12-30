/**
 * The `github.pull_request.closed` subscriber on fakes: what it asks gc for,
 * when it does nothing, and its single retry. The end-to-end run over real
 * worktrees lives in `packages/cli/src/__tests__/pr-end-gc.test.ts`.
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import { mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { spawnSync } from "node:child_process"
import { join } from "node:path"
import { parseGcBodyLists, type WorktreeGcRunInput } from "../gc.js"
import { createPrEndGc, hasOpenFilesUnder, localClonesOf, viewPrWithGh, type PrEndGcDeps, type PrEndView } from "../pr-end-gc.js"
import { runGh } from "../runner.js"

vi.mock("../runner.js", () => ({ runGh: vi.fn() }))

const RETRY = 1000
const closed = { type: "github.pull_request.closed", data: { repo: "acme/widgets", number: 7, merged: true } }
const merged: PrEndView = { state: "MERGED", headRefName: "feat", baseRefName: "main", isCrossRepository: false }

function harness(overrides: Partial<PrEndGcDeps> = {}) {
  const copies = new Set(["/copies/feat"])
  const runs: WorktreeGcRunInput[] = []
  const deps: PrEndGcDeps = {
    enabled: async () => true,
    viewPr: vi.fn(async () => merged),
    reposFor: async () => ["/repo"],
    worktreesOnBranch: async () => [...copies],
    runGc: async input => {
      runs.push(input)
      return { mode: "apply", outcomes: [] }
    },
    liveSessionCwds: () => [],
    hasOpenFiles: async () => false,
    log: () => {},
    retryDelayMs: RETRY,
    ...overrides,
  }
  return { gc: createPrEndGc(deps), deps, runs, copies }
}

async function fire(gc: ReturnType<typeof createPrEndGc>, ms = RETRY): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms)
  await gc.idle()
}

afterEach(() => {
  vi.useRealTimers()
})

describe("pr-end gc", () => {
  it("runs gc on the head branch only, never salvaging, with a 2 h idle floor", async () => {
    const { gc, runs } = harness()
    gc.onEvent(closed)
    await gc.idle()
    expect(runs).toMatchObject([
      { repoRoot: "/repo", apply: true, salvageDirty: false, onlyBranches: ["feat"], minIdleHoursFloor: 2 },
    ])
    gc.stop()
  })

  it("does nothing when the setting is off", async () => {
    const { gc, deps, runs } = harness({ enabled: async () => false })
    gc.onEvent(closed)
    await gc.idle()
    expect(deps.viewPr).not.toHaveBeenCalled()
    expect(runs).toEqual([])
  })

  it.each([
    ["reopened", { ...merged, state: "OPEN" }],
    ["from a fork", { ...merged, isCrossRepository: true }],
    ["from main", { ...merged, headRefName: "main", baseRefName: "release" }],
  ])("leaves a PR that is %s alone", async (_name, view) => {
    const { gc, runs } = harness({ viewPr: async () => view })
    gc.onEvent(closed)
    await gc.idle()
    expect(runs).toEqual([])
    gc.stop()
  })

  it("retries once, after the idle window, while the copy is still there", async () => {
    vi.useFakeTimers()
    const { gc, runs } = harness()
    gc.onEvent(closed)
    gc.onEvent(closed)
    await gc.idle()
    expect(runs).toHaveLength(1)
    await fire(gc, RETRY - 1)
    expect(runs).toHaveLength(1)
    await fire(gc, 1)
    expect(runs).toHaveLength(2)
    await fire(gc, RETRY * 10)
    expect(runs).toHaveLength(2)
  })

  it("takes up a PR closed again once the retry window has passed", async () => {
    vi.useFakeTimers()
    const { gc, deps, copies } = harness()
    copies.clear()
    gc.onEvent(closed)
    await gc.idle()
    await fire(gc, RETRY + 1)
    vi.mocked(deps.viewPr).mockClear()
    gc.onEvent(closed)
    gc.onEvent(closed)
    await gc.idle()
    expect(deps.viewPr).toHaveBeenCalledTimes(1)
    gc.stop()
  })

  it("drops the retry when the copy is gone", async () => {
    vi.useFakeTimers()
    const { gc, deps, copies } = harness()
    gc.onEvent(closed)
    await gc.idle()
    copies.clear()
    await fire(gc)
    expect(deps.viewPr).toHaveBeenCalledTimes(1)
  })

  it("keeps everything when the forge cannot answer", async () => {
    vi.useFakeTimers()
    const viewPr = vi.fn(async (): Promise<PrEndView> => {
      throw new Error("gh: network is unreachable")
    })
    const { gc, runs } = harness({ viewPr })
    gc.onEvent(closed)
    await gc.idle()
    await fire(gc)
    await fire(gc, RETRY * 10)
    expect(viewPr).toHaveBeenCalledTimes(2)
    expect(runs).toEqual([])
  })

  it("vetoes a removal for a session started meanwhile, an open file, or an lsof failure", async () => {
    let cwds: string[] = []
    let openFiles = async (): Promise<boolean> => false
    const { gc, runs } = harness({ liveSessionCwds: () => cwds, hasOpenFiles: () => openFiles() })
    gc.onEvent(closed)
    await gc.idle()
    const refuse = runs[0]!.refuseRemoval!
    expect(await refuse("/copies/feat")).toBeNull()
    cwds = ["/copies/feat/packages"]
    expect(await refuse("/copies/feat")).toMatch(/live session/)
    cwds = []
    openFiles = async () => true
    expect(await refuse("/copies/feat")).toMatch(/file open/)
    openFiles = async () => {
      throw new Error("lsof failed")
    }
    await expect(refuse("/copies/feat")).rejects.toThrow("lsof failed")
    gc.stop()
  })
})

describe("hasOpenFilesUnder", () => {
  it("sees a file held open under the directory, and nothing once it is closed", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "pr-end-lsof-")))
    try {
      await writeFile(join(dir, "held.txt"), "x")
      const handle = await open(join(dir, "held.txt"), "r")
      try {
        expect(await hasOpenFilesUnder(dir)).toBe(true)
      } finally {
        await handle.close()
      }
      expect(await hasOpenFilesUnder(dir)).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe("viewPrWithGh", () => {
  const answer = (stdout: string, exitCode = 0) =>
    vi.mocked(runGh).mockResolvedValueOnce({ exitCode, stdout, stderr: exitCode ? "boom" : "" })

  it("returns the four fields, and throws on a failure or another shape", async () => {
    answer(JSON.stringify(merged))
    expect(await viewPrWithGh("acme/widgets", 7)).toEqual(merged)
    answer("", 1)
    await expect(viewPrWithGh("acme/widgets", 7)).rejects.toThrow("boom")
    answer(JSON.stringify({ state: "MERGED" }))
    await expect(viewPrWithGh("acme/widgets", 7)).rejects.toThrow(/unexpected shape/)
  })
})

describe("localClonesOf", () => {
  it("matches the origin in any spelling, keeps every clone, honours maintain.exclude", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "pr-end-clones-")))
    try {
      const clone = (name: string, url: string): string => {
        const dir = join(root, name)
        spawnSync("git", ["init", "-q", dir])
        spawnSync("git", ["-C", dir, "remote", "add", "origin", url])
        return dir
      }
      const ssh = clone("a", "git@github.com:Acme/Widgets.git")
      const https = clone("b", "https://github.com/acme/widgets")
      const excluded = clone("c", "https://github.com/acme/widgets.git")
      const other = clone("d", "https://github.com/acme/gadgets.git")
      const found = await localClonesOf(
        { maintain: { workspaces: false, discover: false, repos: [ssh, https, excluded, other], exclude: [excluded] } },
        "acme/widgets",
      )
      expect(found.sort()).toEqual([ssh, https])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe("parseGcBodyLists", () => {
  it("refuses a malformed onlyBranches instead of widening the run", () => {
    expect(parseGcBodyLists({})).toEqual({})
    expect(parseGcBodyLists({ onlyBranches: [], noisePaths: ["a", 1] })).toEqual({ onlyBranches: [], noisePaths: ["a"] })
    expect(() => parseGcBodyLists({ onlyBranches: "feat" })).toThrow(/array/)
    expect(() => parseGcBodyLists({ onlyBranches: null })).toThrow(/array/)
    expect(() => parseGcBodyLists({ onlyBranches: [1] })).toThrow(/array/)
  })
})
