/**
 * Low disk space alert: the maintain workflow checks the free space on the
 * repo/worktree volume against a configurable threshold (input or daemon
 * config) and reports + notifies through its existing provider-agnostic
 * `notify` path — never a channel hard-coded in the workflow.
 */
import { describe, expect, it } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { loadWorkflowHandle } from "@agentproto/workflow-loader"
import { maintainWorkflowInput } from "../git/maintain-repos.js"

const ENTRY = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../apps/repo-maintenance/.agentproto/workflows/maintain/entry.mjs",
)
const WORKFLOW = join(dirname(ENTRY), "WORKFLOW.md")

type DiskStatus = {
  thresholdGb: number
  low: boolean
  available: boolean
  freeGb?: number
}
const entry = (await import(pathToFileURL(ENTRY).href)) as {
  DEFAULT_LOW_DISK_FREE_GB: number
  diskSpaceStatus: (b: unknown) => DiskStatus
  diskSpaceLines: (disk: DiskStatus | undefined) => string[]
}

describe("maintain workflow: low disk space alert", () => {
  it("reads the lowest free space across the repo and its worktree volumes against the threshold", async () => {
    const dir = await mkdtemp(join(tmpdir(), "disk-alert-"))
    try {
      const high = entry.diskSpaceStatus({
        input: { repoRoot: dir, lowDiskFreeGb: 1e9 },
        steps: { worktreeGcPlan: { plan: [] } },
      })
      expect(high.available).toBe(true)
      expect(high.low).toBe(true)
      expect(high.thresholdGb).toBe(1e9)
      expect(high.freeGb).toBeGreaterThanOrEqual(0)

      const fine = entry.diskSpaceStatus({
        input: { repoRoot: dir, lowDiskFreeGb: 0 },
        steps: { worktreeGcPlan: { plan: [] } },
      })
      expect(fine.low).toBe(false)

      // No readable path: never alerts on "unknown".
      const unknown = entry.diskSpaceStatus({
        input: { repoRoot: join(dir, "missing"), lowDiskFreeGb: 1e9 },
        steps: {},
      })
      expect(unknown).toMatchObject({ available: false, low: false, thresholdGb: 1e9 })
      // Default threshold when no input is given.
      const fallback = entry.diskSpaceStatus({ input: { repoRoot: dir }, steps: {} })
      expect(fallback.thresholdGb).toBe(entry.DEFAULT_LOW_DISK_FREE_GB)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("names the low-disk warning in the report and triggers the existing provider-agnostic notify path", async () => {
    const dir = await mkdtemp(join(tmpdir(), "disk-alert-report-"))
    try {
      const disk = entry.diskSpaceStatus({
        input: { repoRoot: dir, lowDiskFreeGb: 1e9 },
        steps: { worktreeGcPlan: { plan: [] } },
      })
      const lines = entry.diskSpaceLines(disk)
      expect(lines.join("\n")).toMatch(/Low disk space.*below the 1000000000 GiB threshold/)
      expect(entry.diskSpaceLines({ ...disk, low: false })).toEqual([])

      const handle = await loadWorkflowHandle(WORKFLOW)
      const step = (id: string) =>
        handle.steps.find((s) => s.id === id) as unknown as { compute: (b: unknown) => unknown }
      const shouldNotify = step("shouldNotify").compute
      // Low disk + a configured notify target: notify even with nothing to reclaim.
      expect(
        shouldNotify({
          input: { notify: { provider: "agentpush", alias: "a", address: "b", source: "c" } },
          steps: { diskSpace: disk, branchGcPlan: { summary: { byClass: {} } }, reviewCandidates: [] },
        }),
      ).toBe(true)
      // No notify target configured: never sends (no hard-coded channel).
      expect(
        shouldNotify({
          input: {},
          steps: { diskSpace: disk, branchGcPlan: { summary: { byClass: {} } }, reviewCandidates: [] },
        }),
      ).toBe(false)
      // Healthy disk with nothing to do: silent.
      expect(
        shouldNotify({
          input: { notify: { provider: "telegram", address: "chat" } },
          steps: { diskSpace: { ...disk, low: false }, branchGcPlan: { summary: { byClass: {} } }, reviewCandidates: [] },
        }),
      ).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("passes the configurable threshold from maintain config / run options to the workflow input", () => {
    expect(maintainWorkflowInput("/repo", {}, { lowDiskFreeGb: 35 })).toMatchObject({ lowDiskFreeGb: 35 })
    expect(maintainWorkflowInput("/repo", { lowDiskFreeGb: 50 }, { lowDiskFreeGb: 35 })).toMatchObject({ lowDiskFreeGb: 50 })
    expect(maintainWorkflowInput("/repo", {}, {})).not.toHaveProperty("lowDiskFreeGb")
  })
})
