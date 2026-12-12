/**
 * `planGc` must finish on a large repo: one worktree that is slow, stuck or
 * broken is held with its reason, never left to stall (or fail) the whole
 * plan. Real git fixtures; the forge is a test double, as in `gc.test.ts`.
 *
 * Origin: on a 221-worktree monorepo the plan never finished. Worktrees with
 * a gitignored nested checkout / pnpm virtual store sent the precious-ignored
 * mtime walk through `stat`-followed symlink cycles, entirely in-process (no
 * git or gh child to see), so the plan hung on the first of them.
 */
import { describe, it, expect, afterEach, vi } from "vitest"
import { mkdtemp, rm, writeFile, mkdir, realpath, utimes, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { execArgv, execGit, withExecDeadline } from "../exec.js"
import { planGc } from "../gc.js"
import { computeTreeState, InMemoryVerdictMemoStore } from "../status.js"
import type { ForgeClient, ForgePullRequestRef } from "../forge.js"

vi.setConfig({ testTimeout: 60_000 })

const cleanupPaths: string[] = []
afterEach(async () => {
  while (cleanupPaths.length) await rm(cleanupPaths.pop()!, { recursive: true, force: true })
})

const FROZEN_NOW = () => "2026-07-15T00:00:00.000Z"
const HOUR_AGO = () => new Date(Date.now() - 61 * 60 * 1000)

async function makeRepo(ignore: string): Promise<string> {
  const repo = await realpath(await mkdtemp(join(tmpdir(), "wt-gc-bounded-")))
  cleanupPaths.push(repo)
  await execGit(repo, ["init", "-b", "main"])
  await execGit(repo, ["config", "user.email", "t@e.com"])
  await execGit(repo, ["config", "user.name", "T"])
  await writeFile(join(repo, ".gitignore"), ignore)
  await execGit(repo, ["add", ".gitignore"])
  await execGit(repo, ["commit", "-m", "init"])
  return repo
}

/** A branch with one commit main does not contain, so classification has to ask the forge. */
async function addDivergedWorktree(repo: string, branch: string): Promise<string> {
  await execGit(repo, ["branch", branch])
  const wtPath = join(repo, "..", `${branch.replace(/\W/g, "-")}-${Math.random().toString(36).slice(2)}`)
  cleanupPaths.push(wtPath)
  await execGit(repo, ["worktree", "add", wtPath, branch])
  await writeFile(join(wtPath, "work.txt"), "work\n")
  await execGit(wtPath, ["add", "work.txt"])
  await execGit(wtPath, ["commit", "-m", "work"])
  await ageIndex(wtPath)
  return wtPath
}

async function ageIndex(wtPath: string): Promise<void> {
  const res = await execGit(wtPath, ["rev-parse", "--path-format=absolute", "--git-path", "index"])
  await utimes(res.stdout.trim(), HOUR_AGO(), HOUR_AGO())
}

class FakeForgeClient implements ForgeClient {
  constructor(private readonly onBranch: (branch: string) => Promise<ForgePullRequestRef[]> = async () => []) {}
  pullRequestsForBranch(branch: string): Promise<ForgePullRequestRef[]> {
    return this.onBranch(branch)
  }
  async pullRequestsForCommit(): Promise<ForgePullRequestRef[]> {
    return []
  }
  async ensurePullHeadFetched(): Promise<void> {}
}

describe("planGc on a large or broken repo", () => {
  it("classifies a worktree whose ignored data holds symlink cycles (the old walk followed them forever)", async () => {
    const repo = await makeRepo("data/\n")
    const wtPath = await addDivergedWorktree(repo, "feat/cycles")
    // Two links back to their own directory: following them gives 2^depth
    // paths before the OS refuses (ELOOP), i.e. an endless walk.
    await mkdir(join(wtPath, "data"), { recursive: true })
    await writeFile(join(wtPath, "data", "keep.json"), "{}\n")
    await symlink(".", join(wtPath, "data", "a"))
    await symlink(".", join(wtPath, "data", "b"))
    // A symlinked dependency tree, as pnpm lays out node_modules, is skipped.
    await mkdir(join(wtPath, "data", "node_modules"), { recursive: true })
    await symlink("..", join(wtPath, "data", "node_modules", "self"))
    for (const p of ["data/keep.json", "data/node_modules", "data"]) await utimes(join(wtPath, p), HOUR_AGO(), HOUR_AGO())

    const started = Date.now()
    const plan = await planGc({
      repoRoot: repo,
      repoName: "test-repo",
      forge: new FakeForgeClient(),
      memo: new InMemoryVerdictMemoStore(),
      defaultBranchRef: "main",
      now: FROZEN_NOW,
      // The guard under test is the walk itself, not the deadline around it.
      worktreeTimeoutMs: 0,
    })
    expect(Date.now() - started).toBeLessThan(20_000)
    const entry = plan.find((e) => e.path === wtPath)
    expect(entry?.holdReason).not.toBe("classify-failed")
    expect(entry?.tree).toMatchObject({ state: "dirty", preciousIgnored: ["data/"] })
  }, 30_000)

  it("a worktree whose forge call never answers is held as classify-failed; the others still classify and progress reaches total", async () => {
    const repo = await makeRepo("")
    const stuck = await addDivergedWorktree(repo, "feat/stuck")
    const fine = await addDivergedWorktree(repo, "feat/fine")
    const forge = new FakeForgeClient(async (branch) => (branch === "feat/stuck" ? new Promise<never>(() => {}) : []))
    const progress: Array<[number, number]> = []

    const plan = await planGc({
      repoRoot: repo,
      repoName: "test-repo",
      forge,
      memo: new InMemoryVerdictMemoStore(),
      defaultBranchRef: "main",
      now: FROZEN_NOW,
      worktreeTimeoutMs: 1_000,
      onProgress: (done, total) => progress.push([done, total]),
    })

    const stuckEntry = plan.find((e) => e.path === stuck)
    expect(stuckEntry).toMatchObject({ class: "hold", holdReason: "classify-failed", branch: "feat/stuck" })
    expect(stuckEntry?.holdDetail).toContain("timed out after 1000ms")
    const fineEntry = plan.find((e) => e.path === fine)
    expect(fineEntry?.holdReason).not.toBe("classify-failed")
    expect(fineEntry?.tree).toBeDefined()
    expect(progress.at(-1)).toEqual([2, 2])
  })

  it("a worktree whose classification throws is held with the error instead of failing the whole plan", async () => {
    const repo = await makeRepo("")
    const broken = await addDivergedWorktree(repo, "feat/broken")
    const fine = await addDivergedWorktree(repo, "feat/fine-2")
    // The forge is down for that branch, so integration falls back to the
    // memo, and the memo read itself fails: nothing on that path catches it.
    const forge = new FakeForgeClient(async (branch) => {
      if (branch === "feat/broken") throw new Error("forge down")
      return []
    })
    class UnreadableMemo extends InMemoryVerdictMemoStore {
      override async get(repo: string, branch: string, tipSha: string) {
        if (branch === "feat/broken") throw new Error("memo store unreadable")
        return super.get(repo, branch, tipSha)
      }
    }

    const plan = await planGc({
      repoRoot: repo,
      repoName: "test-repo",
      forge,
      memo: new UnreadableMemo(),
      defaultBranchRef: "main",
      now: FROZEN_NOW,
    })

    expect(plan.find((e) => e.path === broken)).toMatchObject({
      class: "hold",
      holdReason: "classify-failed",
      holdDetail: "memo store unreadable",
    })
    expect(plan.find((e) => e.path === fine)?.tree).toBeDefined()
  })
})

describe("precious-ignored mtime walk bounds", () => {
  it("throws past ignoredWalkMaxEntries and never counts artifact directories", async () => {
    const repo = await makeRepo("data/\n")
    const wtPath = await addDivergedWorktree(repo, "feat/big")
    await mkdir(join(wtPath, "data", "node_modules"), { recursive: true })
    for (let i = 0; i < 20; i++) await writeFile(join(wtPath, "data", "node_modules", `dep${i}.js`), "x\n")
    await writeFile(join(wtPath, "data", "one.json"), "{}\n")

    // data/ + one.json (node_modules is skipped, its 20 files never visited).
    await expect(
      computeTreeState(repo, wtPath, { ignoredArtifacts: ["node_modules"], ignoredWalkMaxEntries: 2 }),
    ).resolves.toMatchObject({ state: "dirty" })

    for (let i = 0; i < 5; i++) await writeFile(join(wtPath, "data", `more${i}.json`), "{}\n")
    await expect(
      computeTreeState(repo, wtPath, { ignoredArtifacts: ["node_modules"], ignoredWalkMaxEntries: 2 }),
    ).rejects.toThrow(/mtime walk passed 2 entries/)
  })
})

describe("exec timeouts", () => {
  it("timeoutMs kills the child and flags the result", async () => {
    const started = Date.now()
    const res = await execArgv("sleep", ["30"], tmpdir(), { timeoutMs: 200, killGraceMs: 200 })
    expect(Date.now() - started).toBeLessThan(10_000)
    expect(res.timedOut).toBe(true)
    expect(res.exitCode).not.toBe(0)
    expect(res.stderr).toContain("timed out after 200ms")
  })

  it("a child spawned inside withExecDeadline dies when the deadline aborts", async () => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(new Error("deadline")), 200)
    const started = Date.now()
    const res = await withExecDeadline(controller.signal, () => execArgv("sleep", ["30"], tmpdir(), { killGraceMs: 200 }))
    expect(Date.now() - started).toBeLessThan(10_000)
    expect(res.exitCode).not.toBe(0)
    expect(res.timedOut).toBeUndefined()
  })
})
