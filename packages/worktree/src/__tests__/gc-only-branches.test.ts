/**
 * `onlyBranches`: a run restricted to some branches never reads nor touches
 * the other worktrees. `refuseRemoval`: the caller's veto, asked last. Real
 * git, fake forge (same posture as gc.test.ts).
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { execGit } from "../exec.js"
import { applyGc, planGc, type PlanGcInput } from "../gc.js"
import { InMemoryVerdictMemoStore } from "../status.js"
import type { ForgeClient } from "../forge.js"

vi.setConfig({ testTimeout: 60_000 })

const cleanup: string[] = []
afterEach(async () => {
  while (cleanup.length) await rm(cleanup.pop()!, { recursive: true, force: true })
})

const exists = (p: string) => stat(p).then(() => true, () => false)

/** Two `fresh`, clean worktrees: both reclaimable by a full sweep. */
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "gc-only-branches-")))
  cleanup.push(root)
  const repo = join(root, "repo")
  await mkdir(repo)
  await execGit(repo, ["init", "-q", "-b", "main"])
  await execGit(repo, ["config", "user.email", "t@example.com"])
  await execGit(repo, ["config", "user.name", "t"])
  await writeFile(join(repo, "README.md"), "hi\n")
  await execGit(repo, ["add", "."])
  await execGit(repo, ["commit", "-q", "-m", "init"])
  const target = join(root, "target")
  const other = join(root, "other")
  await execGit(repo, ["worktree", "add", "-q", "-b", "done", target])
  await execGit(repo, ["worktree", "add", "-q", "-b", "other", other])
  const forge: ForgeClient = {
    pullRequestsForBranch: async () => [],
    pullRequestsForCommit: async () => [],
    ensurePullHeadFetched: async () => {},
  }
  const input: PlanGcInput = {
    repoRoot: repo,
    repoName: "test-repo",
    forge,
    memo: new InMemoryVerdictMemoStore(),
    defaultBranchRef: "main",
    sessionsPath: join(root, "no-sessions.json"),
    activeMinutes: 0,
  }
  return { target, other, input }
}

describe("onlyBranches", () => {
  it("plans and removes only the worktree on a listed branch", async () => {
    const { target, other, input } = await fixture()
    const restricted = { ...input, onlyBranches: ["done"] }
    const plan = await planGc(restricted)
    expect(plan.map((e) => e.path)).toEqual([target])
    expect(await applyGc(plan, restricted)).toMatchObject([{ result: "reclaimed", path: target }])
    expect(await exists(target)).toBe(false)
    expect(await exists(other)).toBe(true)
  })

  it("drops the other entries of a full plan at apply time", async () => {
    const { target, other, input } = await fixture()
    const plan = await planGc(input)
    expect(plan).toHaveLength(2)
    expect(await applyGc(plan, { ...input, onlyBranches: ["done"] })).toMatchObject([{ path: target }])
    expect(await exists(other)).toBe(true)
  })

  it("matches nothing for an empty list", async () => {
    const { input } = await fixture()
    expect(await planGc({ ...input, onlyBranches: [] })).toEqual([])
  })
})

describe("refuseRemoval", () => {
  it.each([
    ["a reason", async () => "a process holds a file open in it", "a process holds a file open in it"],
    [
      "a throw",
      async (): Promise<string | null> => {
        throw new Error("lsof missing")
      },
      "removal check failed: lsof missing",
    ],
  ])("keeps the worktree on %s", async (_name, refuseRemoval, reason) => {
    const { target, input } = await fixture()
    const restricted = { ...input, onlyBranches: ["done"] }
    const plan = await planGc(restricted)
    expect(await applyGc(plan, { ...restricted, refuseRemoval })).toMatchObject([{ result: "skipped-stale", reason }])
    expect(await exists(target)).toBe(true)
  })
})
