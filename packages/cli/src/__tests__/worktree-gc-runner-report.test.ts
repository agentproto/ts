/**
 * Runtime-owned half of the repo-maintenance Worktrees contract: runs the
 * REAL daemon port (`makeWorktreeGcRunner`) over a fixture repo with linked
 * worktrees and pins the result shape the app-side report helpers consume
 * (`plan` IS the entry array; every entry carries `tree`). The app-side half
 * lives in the app source repository and feeds a literal of this shape
 * through its own report helpers.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { realpathSync, utimesSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"


vi.mock("@agentproto/worktree", async importOriginal => {
  const real = await importOriginal<typeof import("@agentproto/worktree")>()
  // No `gh`/network in a unit test — the engine already treats an
  // unreachable forge as "unknown", which is all this test needs.
  return { ...real, createForgeClient: async () => new real.UnreachableForgeClient("test: no forge") }
})

import { makeWorktreeGcRunner } from "../commands/worktree.js"

vi.setConfig({ testTimeout: 60_000 })

const cleanupPaths: string[] = []
const savedEnv: Record<string, string | undefined> = {}

beforeEach(async () => {
  // Isolate every ~/.agentproto read (sessions registry, verdict memo) and the
  // orphan-scan pool from the real machine.
  const home = realpathSync(await mkdtemp(join(tmpdir(), "wt-gc-report-home-")))
  cleanupPaths.push(home)
  for (const k of ["HOME", "AGENTPROTO_WORKTREES_ROOT"]) savedEnv[k] = process.env[k]
  process.env["HOME"] = home
  process.env["AGENTPROTO_WORKTREES_ROOT"] = join(home, "worktrees")
})

afterEach(async () => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  for (const p of cleanupPaths.splice(0)) await rm(p, { recursive: true, force: true }).catch(() => {})
})

function git(cwd: string, ...args: string[]): void {
  const res = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" })
  if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`)
}

/**
 * Ages a linked worktree's own git index past the gc engine's default
 * recent-activity window (60 min). `git worktree add` writes a brand-new
 * index, which the engine reads as "someone touched this worktree moments
 * ago" and therefore holds — these fixtures are meant to model idle
 * worktrees, the shape the reclaim/salvage classification is about.
 */
function backdateWorktreeIndex(wtPath: string): void {
  const res = spawnSync(
    "git",
    ["-C", wtPath, "rev-parse", "--path-format=absolute", "--git-path", "index"],
    { encoding: "utf8" },
  )
  if (res.status !== 0) throw new Error(`git rev-parse index: ${res.stderr}`)
  const old = new Date(Date.now() - 61 * 60 * 1000)
  utimesSync(res.stdout.trim(), old, old)
}

async function makeRepoWithLinkedWorktrees(): Promise<{ repo: string; worktrees: string[] }> {
  const repo = realpathSync(await mkdtemp(join(tmpdir(), "wt-gc-report-repo-")))
  cleanupPaths.push(repo)
  git(repo, "init", "-q", "-b", "main")
  git(repo, "config", "user.email", "t@t.t")
  git(repo, "config", "user.name", "t")
  await writeFile(join(repo, "f"), "x")
  git(repo, "add", ".")
  git(repo, "commit", "-q", "-m", "init")

  const pool = realpathSync(await mkdtemp(join(tmpdir(), "wt-gc-report-pool-")))
  cleanupPaths.push(pool)
  const worktrees: string[] = []
  for (const name of ["one", "two", "three"]) {
    const path = join(pool, name)
    git(repo, "worktree", "add", "-q", "-b", `wt/${name}`, path)
    backdateWorktreeIndex(path)
    worktrees.push(path)
  }
  // One dirty worktree, so the plan isn't trivially uniform.
  await writeFile(join(worktrees[2]!, "wip.txt"), "uncommitted\n")
  return { repo, worktrees }
}

describe("worktree_gc dry run → maintain report", () => {
  it("classifies every linked worktree and the report counts them by class", async () => {
    const { repo, worktrees } = await makeRepoWithLinkedWorktrees()

    const result = await makeWorktreeGcRunner()({
      repoRoot: repo,
      apply: false,
      salvageDirty: false,
      includeDetached: false,
      protectedPaths: [],
    })

    // The real shape: `plan` IS the entry array (the app reads it as such).
    expect(result.mode).toBe("plan")
    const plan = (result as { plan: Array<{ path: string; class: string; tree?: string; holdReason?: string }> }).plan
    expect(Array.isArray(plan)).toBe(true)
    expect(plan.map(e => e.path).sort()).toEqual([...worktrees].sort())
    for (const e of plan) {
      expect(typeof e.class).toBe("string")
      // The app's held-worktree reader keys off `tree`, so the runner must
      // keep emitting it on every entry.
      expect(typeof e.tree).toBe("string")
    }
    const expected: Record<string, number> = { reclaim: 0, salvage: 0, hold: 0 }
    for (const e of plan) expected[e.class] = (expected[e.class] ?? 0) + 1
    expect(Object.values(expected).reduce((a, b) => a + b, 0)).toBe(3)
  })

  it("threads activeMinutes to the engine: a just-created worktree holds by default, reclaims with activeMinutes: 0", async () => {
    const repo = realpathSync(await mkdtemp(join(tmpdir(), "wt-gc-recent-repo-")))
    cleanupPaths.push(repo)
    git(repo, "init", "-q", "-b", "main")
    git(repo, "config", "user.email", "t@t.t")
    git(repo, "config", "user.name", "t")
    await writeFile(join(repo, "f"), "x")
    git(repo, "add", ".")
    git(repo, "commit", "-q", "-m", "init")
    // No real remote in a unit fixture — mint the ref the engine resolves as
    // the default branch, so a tip==main worktree classifies `fresh` (and
    // therefore reclaim when clean) rather than an offline/unknown verdict.
    git(repo, "update-ref", "refs/remotes/origin/main", "HEAD")

    const pool = realpathSync(await mkdtemp(join(tmpdir(), "wt-gc-recent-pool-")))
    cleanupPaths.push(pool)
    const path = join(pool, "fresh")
    // Deliberately NOT backdated: a brand-new index is the point of this test.
    git(repo, "worktree", "add", "-q", "-b", "wt/fresh", path)

    const held = await makeWorktreeGcRunner()({
      repoRoot: repo,
      apply: false,
      salvageDirty: false,
      includeDetached: false,
      protectedPaths: [],
    })
    expect(held.mode).toBe("plan")
    const heldEntry = (held as { plan: Array<{ path: string; class: string; holdReason?: string }> }).plan
      .find(e => e.path === path)
    expect(heldEntry?.class).toBe("hold")
    expect(heldEntry?.holdReason).toBe("recent-activity")

    const ungated = await makeWorktreeGcRunner()({
      repoRoot: repo,
      apply: false,
      salvageDirty: false,
      includeDetached: false,
      protectedPaths: [],
      activeMinutes: 0,
    })
    expect(ungated.mode).toBe("plan")
    const ungatedEntry = (ungated as { plan: Array<{ path: string; class: string }> }).plan
      .find(e => e.path === path)
    expect(ungatedEntry?.class).toBe("reclaim")
  })
})
