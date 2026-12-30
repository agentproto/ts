/**
 * The repo-maintenance `maintain` report's Worktrees section read the wrong
 * key of `worktree_gc`'s dry-run result (`plan.worktrees`, a key that never
 * existed) and printed "0 worktree(s) classified" for a repo with 14 linked
 * worktrees. This runs the REAL daemon port (`makeWorktreeGcRunner`) over a
 * fixture repo with linked worktrees and feeds its result straight into the
 * workflow's own report helpers, so the two can't drift apart again.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { realpathSync, utimesSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"

vi.mock("@agentproto/worktree", async importOriginal => {
  const real = await importOriginal<typeof import("@agentproto/worktree")>()
  // No `gh`/network in a unit test — the engine already treats an
  // unreachable forge as "unknown", which is all this test needs.
  return { ...real, createForgeClient: async () => new real.UnreachableForgeClient("test: no forge") }
})

import { makeWorktreeGcRunner } from "../commands/worktree.js"

vi.setConfig({ testTimeout: 60_000 })

const ENTRY = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "apps",
  "repo-maintenance",
  ".agentproto",
  "workflows",
  "maintain",
  "entry.mjs",
)

const cleanupPaths: string[] = []
const savedEnv: Record<string, string | undefined> = {}

beforeEach(async () => {
  // Isolate every ~/.agentproto read (sessions registry, verdict memo) and the
  // orphan-scan pool from the real machine.
  const home = realpathSync(await mkdtemp(join(tmpdir(), "wt-gc-report-home-")))
  cleanupPaths.push(home)
  for (const k of ["HOME", "AGENTPROTO_HOME", "AGENTPROTO_WORKTREES_ROOT"]) savedEnv[k] = process.env[k]
  delete process.env["AGENTPROTO_HOME"]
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
    // Every kept worktree reaches the client with its reason.
    if (result.mode !== "plan") throw new Error("expected a plan")
    expect(result.plan.filter(e => e.class === "hold" && !e.heldBecause)).toEqual([])
    expect(result.plan.find(e => e.path === worktrees[2])?.heldBecause).toBe("recent-activity")

    // The real shape: `plan` IS the entry array.
    expect(result.mode).toBe("plan")
    const plan = (result as { plan: Array<{ path: string; class: string }> }).plan
    expect(Array.isArray(plan)).toBe(true)
    expect(plan.map(e => e.path).sort()).toEqual([...worktrees].sort())

    const entry = (await import(pathToFileURL(ENTRY).href)) as {
      summarizeWorktreePlan: (r: unknown) => { total: number; byClass: Record<string, number> }
      buildReport: (b: unknown) => string
      reviewableWorktrees: (r: unknown) => Map<string, string>
    }
    const summary = entry.summarizeWorktreePlan(result)
    expect(summary.total).toBe(3)
    const expected: Record<string, number> = { reclaim: 0, salvage: 0, hold: 0 }
    for (const e of plan) expected[e.class] = (expected[e.class] ?? 0) + 1
    expect(summary.byClass).toEqual(expected)

    // The held-worktree review reads the SAME real result: idle + clean
    // worktrees qualify, the dirty one doesn't. (It read `tree.state` while
    // the daemon sends `tree: "clean"` — every worktree was silently dropped.)
    // These fixture worktrees classify reclaim/salvage, so mark them all
    // `hold` to exercise exactly the field reads on the real entry shape.
    const asHeld = { ...result, plan: plan.map(e => ({ ...e, class: "hold" })) }
    const reviewable = entry.reviewableWorktrees(asHeld)
    expect([...reviewable.keys()].sort()).toEqual([worktrees[0]!, worktrees[1]!].sort())
    expect(reviewable.get(worktrees[0]!)).toBe("wt/one")

    const report = entry.buildReport({ input: {}, steps: { worktreeGcPlan: result } })
    expect(report).toContain("`plan` — 3 worktree(s) classified")
    expect(report).toContain(`reclaim=${expected.reclaim} salvage=${expected.salvage} hold=${expected.hold}`)
  })

  it("settles leftovers and nothing else: dry without apply, and never a worktree an installed app runs from", async () => {
    const { repo, worktrees } = await makeRepoWithLinkedWorktrees()
    const dirty = worktrees[2]!
    const old = Date.now() - 72 * 3_600_000
    utimesSync(join(dirty, "wip.txt"), old / 1000, old / 1000)
    const git1 = (...args: string[]) => spawnSync("git", ["-C", dirty, ...args], { encoding: "utf8" }).stdout.trim()
    const oldDate = { GIT_AUTHOR_DATE: new Date(old).toISOString(), GIT_COMMITTER_DATE: new Date(old).toISOString() }
    spawnSync("git", ["-C", dirty, "commit", "-q", "--amend", "--no-edit"], { env: { ...process.env, ...oldDate } })
    utimesSync(join(dirty, "f"), old / 1000, old / 1000)
    const sha = git1("rev-parse", "HEAD")
    // No remote in a unit fixture: a tip on the default branch needs no forge to be classified.
    git(repo, "update-ref", "refs/remotes/origin/main", sha)
    const run = (apply: boolean) =>
      makeWorktreeGcRunner()({
        repoRoot: repo, apply, salvageDirty: false, includeDetached: false, protectedPaths: [],
        leftovers: [{ action: "park", path: dirty, sha }],
      })

    const empty = { repoRoot: repo, apply: true, salvageDirty: false, includeDetached: false, protectedPaths: [], leftovers: [] }
    expect(await makeWorktreeGcRunner()(empty)).toEqual({ mode: "apply", outcomes: [], leftovers: [] })

    expect(await run(false)).toMatchObject({ mode: "plan", plan: [], leftovers: [{ result: "would-park" }] })
    expect(git1("rev-parse", "HEAD")).toBe(sha)

    const apps = join(process.env["HOME"]!, ".agentproto", "apps.json")
    await mkdir(dirname(apps), { recursive: true })
    await writeFile(apps, JSON.stringify({ apps: [{ appId: "a", dir: join(dirty, "app") }] }))
    expect(await run(true)).toMatchObject({ leftovers: [{ result: "skipped", reason: expect.stringContaining("installed app") }] })
    await rm(apps)

    expect(await run(true)).toMatchObject({ mode: "apply", outcomes: [], leftovers: [{ result: "parked", branch: "wt/three" }] })
    expect(git1("status", "--porcelain")).toBe("")
    // The clean, reclaimable worktrees were not swept along.
    expect(spawnSync("git", ["-C", repo, "worktree", "list"], { encoding: "utf8" }).stdout).toContain(worktrees[0])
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

  it("projects a prunable worktree on a canary/* branch as a hold instead of throwing", async () => {
    const { repo } = await makeRepoWithLinkedWorktrees()
    const pool = realpathSync(await mkdtemp(join(tmpdir(), "wt-gc-canary-pool-")))
    cleanupPaths.push(pool)
    const gone = join(pool, "canary-gone")
    git(repo, "worktree", "add", "-q", "-b", "canary/main-12-26", gone)
    await rm(gone, { recursive: true, force: true })

    const result = await makeWorktreeGcRunner()({
      repoRoot: repo, apply: false, salvageDirty: false, includeDetached: false, protectedPaths: [],
    })
    const plan = (result as { plan: Array<{ path: string; class: string; holdReason?: string; prunable?: boolean }> }).plan
    expect(plan.find(e => e.path === gone)).toMatchObject({ class: "hold", holdReason: "canary-branch", prunable: true })
  })
})

describe("worktree_gc and the host's own files", () => {
  it("keeps a worktree that holds the access records or the configuration", async () => {
    const { repo, worktrees } = await makeRepoWithLinkedWorktrees()
    // A tip on the default branch needs no forge to be classified.
    git(repo, "update-ref", "refs/remotes/origin/main", "HEAD")
    const run = async () => {
      const result = await makeWorktreeGcRunner()({ repoRoot: repo, apply: false, salvageDirty: false, includeDetached: false })
      const plan = (result as { plan: Array<{ path: string; class: string }> }).plan
      return plan.find(e => e.path === worktrees[0])?.class
    }
    expect(await run()).toBe("reclaim")
    process.env["AGENTPROTO_HOME"] = join(worktrees[0]!, "state")
    expect(await run()).toBe("hold")
  })
})
