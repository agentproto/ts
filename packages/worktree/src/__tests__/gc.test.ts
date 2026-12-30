/**
 * `gc` (PLAN.md §5, PR-D) safety tests. Mocked-git tests prove nothing about
 * the thing that matters here — every test below drives a real disposable
 * git repo + real `git worktree add`/`remove` (the same posture as
 * `status.test.ts` and `worktree-tools.test.ts`). The one exception is the
 * forge, which is always a test double (`FakeForgeClient` /
 * `UnreachableForgeClient`) — exactly like `status.test.ts` — since the
 * reconciliation rule's own contract is to depend on `ForgeClient` as an
 * interface, never a live network call.
 *
 * `node:child_process`'s `spawn` is wrapped (not mocked away — the real
 * implementation still runs) so the reclaim-argv test can assert on the
 * literal argv git received, the strongest possible check that `--force`
 * never rides along on a reclaim removal.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest"
import { mkdtemp, rm, writeFile, mkdir, realpath, readFile, symlink, utimes, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, dirname } from "node:path"

const spawnSpy = vi.fn()
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>()
  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) => {
      spawnSpy(...args)
      return actual.spawn(...args)
    },
  }
})

import { execGit } from "../exec.js"
import { planGc, applyGc, classifyForGc, isProtectedPath, reclaimOneWorktree, type GcApplyOutcome } from "../gc.js"
import { InMemoryVerdictMemoStore, listGitWorktrees, type IntegrationState } from "../status.js"
import { UnreachableForgeClient, type ForgeClient, type ForgePullRequestRef } from "../forge.js"

// Real git fixtures: dozens of spawns per test (same posture as
// branch-gc.test.ts's setConfig — the suite predates it and has been timing
// out per-test at the default 5s on a loaded external-SSD host since).
vi.setConfig({ testTimeout: 60_000 })

// ── fixtures (same shape as status.test.ts) ─────────────────────────────

async function makeRepo(): Promise<string> {
  const repo = await realpath(await mkdtemp(join(tmpdir(), "wt-gc-")))
  await execGit(repo, ["init", "-b", "main"])
  await execGit(repo, ["config", "user.email", "t@e.com"])
  await execGit(repo, ["config", "user.name", "T"])
  await writeFile(join(repo, "README.md"), "hello\n")
  await execGit(repo, ["add", "README.md"])
  await execGit(repo, ["commit", "-m", "init"])
  return repo
}

async function headSha(repoRoot: string, ref = "HEAD"): Promise<string> {
  const res = await execGit(repoRoot, ["rev-parse", ref])
  return res.stdout.trim()
}

/**
 * Ages `wtPath`'s own git index past the recent-activity guard's window
 * (`DEFAULT_GC_ACTIVE_MINUTES`, gc.ts) — i.e. "nobody has been in this
 * worktree for an hour". `git worktree add`, `git add` and `git checkout`
 * all write a brand-new index, which the guard reads as "touched moments
 * ago" and therefore holds; every fixture below is written to model the IDLE
 * worktree its assertion is about, so the fixtures age the index here rather
 * than each call site opting the guard off (`activeMinutes: 0`) and losing
 * the default-on coverage. The guard's own fresh-vs-old behavior is tested
 * explicitly in the "recent-activity" block at the end of this file.
 */
async function backdateIndex(wtPath: string, ageMs = 61 * 60 * 1000): Promise<void> {
  const res = await execGit(wtPath, ["rev-parse", "--path-format=absolute", "--git-path", "index"])
  const old = new Date(Date.now() - ageMs)
  await utimes(res.stdout.trim(), old, old)
}

async function addWorktree(repoRoot: string, path: string, opts: readonly string[], commitish: string): Promise<void> {
  await execGit(repoRoot, ["worktree", "add", ...opts, path, commitish])
  await backdateIndex(path)
}

class FakeForgeClient implements ForgeClient {
  constructor(
    private readonly byBranch: ForgePullRequestRef[] = [],
    private readonly byCommit: ForgePullRequestRef[] = [],
  ) {}
  async pullRequestsForBranch(): Promise<ForgePullRequestRef[]> {
    return this.byBranch
  }
  async pullRequestsForCommit(): Promise<ForgePullRequestRef[]> {
    return this.byCommit
  }
  async ensurePullHeadFetched(): Promise<void> {}
}

function pr(overrides: Partial<ForgePullRequestRef> & { number: number; headRefOid: string }): ForgePullRequestRef {
  return {
    state: "closed",
    merged: true,
    mergedAt: "2026-01-01T00:00:00.000Z",
    headRefName: "irrelevant",
    ...overrides,
  }
}

const FROZEN_NOW = () => "2026-07-15T00:00:00.000Z"

/** Every `git worktree remove` invocation actually captured by the spawn wrapper. */
function worktreeRemoveCalls(): unknown[][] {
  return spawnSpy.mock.calls.filter(
    (call) => call[0] === "git" && Array.isArray(call[1]) && call[1].includes("worktree") && call[1].includes("remove"),
  )
}

/**
 * Every `--force` argv the removal pipeline actually sent to git — the
 * invariant this suite guards. Since fast-remove, a reclaim removal may run
 * the plain `worktree remove` twice (the non-force safety probe + a
 * tolerated-dirt fallback), both without `--force`; the assertion is the
 * same either way: no call git received ever carries `--force`.
 */
function forcedRemoveCalls(): unknown[][] {
  return worktreeRemoveCalls().filter((call) => Array.isArray(call[1]) && call[1].includes("--force"))
}

beforeEach(() => spawnSpy.mockClear())

const cleanupPaths: string[] = []
afterEach(async () => {
  while (cleanupPaths.length) await rm(cleanupPaths.pop()!, { recursive: true, force: true })
})

// ── classifyForGc unit tests (PLAN.md §5.1) ─────────────────────────────

describe("classifyForGc", () => {
  const CLEAN = { state: "clean" as const }
  const DIRTY = { state: "dirty" as const, modified: 1, staged: 0, untracked: 0, newestMtimeMs: null }
  const IDLE = { state: "idle" as const, sessions: [] as never[], services: [] as never[] }
  const LIVE = { state: "sessions" as const, sessions: [{ id: "s1", startedAt: "t", status: "running" as const }], services: [] as never[] }
  const DETACHED: IntegrationState = { state: "detached", checkedAt: "t" }
  const MERGED_SQUASH: IntegrationState = { state: "merged", via: "squash", pr: 1, checkedAt: "t", offline: false }
  const FRESH: IntegrationState = { state: "fresh", checkedAt: "t" }
  const PLANS_ONLY_DIRTY = {
    state: "dirty" as const,
    modified: 0,
    staged: 0,
    untracked: 1,
    newestMtimeMs: null,
    onlyUnder: ".plans/",
  }
  const MIXED_PLANS_DIRTY = { state: "dirty" as const, modified: 0, staged: 0, untracked: 2, newestMtimeMs: null }

  it("clean+idle detached with no proof of containment in base is hold, flag or not", () => {
    expect(classifyForGc(CLEAN, DETACHED, IDLE)).toBe("hold")
    expect(classifyForGc(CLEAN, DETACHED, IDLE, { includeDetached: true })).toBe("hold")
    expect(classifyForGc(CLEAN, DETACHED, IDLE, { includeDetached: true, detachedInBase: false })).toBe("hold")
  })

  it("clean+idle detached whose sha is proven in base reclaims without any flag", () => {
    expect(classifyForGc(CLEAN, DETACHED, IDLE, { detachedInBase: true })).toBe("reclaim")
  })

  it("a proven detached worktree is still held when dirty or live", () => {
    expect(classifyForGc(DIRTY, DETACHED, IDLE, { detachedInBase: true })).toBe("hold")
    expect(classifyForGc(CLEAN, DETACHED, LIVE, { detachedInBase: true })).toBe("hold")
  })

  it("--include-detached has no effect on non-detached classes", () => {
    expect(classifyForGc(CLEAN, MERGED_SQUASH, IDLE, { includeDetached: true })).toBe("reclaim")
  })

  it("fresh + dirty is hold regardless of --include-detached — ancestry alone never licenses salvage", () => {
    expect(classifyForGc(DIRTY, FRESH, IDLE, { includeDetached: true })).toBe("hold")
  })

  // ── plans-only: a no-commit worktree whose only dirt is `.plans/` archives instead of holding forever ──

  it("fresh + idle + only `.plans/` untracked => salvage (archived, not discarded)", () => {
    expect(classifyForGc(PLANS_ONLY_DIRTY, FRESH, IDLE)).toBe("salvage")
  })

  it("fresh + `.plans/` AND a real source file => still hold — plans-only must be the ENTIRE dirt", () => {
    expect(classifyForGc(MIXED_PLANS_DIRTY, FRESH, IDLE)).toBe("hold")
  })

  it("fresh + a live session + only `.plans/` => hold — a live session always wins", () => {
    expect(classifyForGc(PLANS_ONLY_DIRTY, FRESH, LIVE)).toBe("hold")
  })

  it("merged (not fresh/detached) + only `.plans/` dirt is unaffected by this rule — falls through to classify()'s ordinary salvage", () => {
    expect(classifyForGc(PLANS_ONLY_DIRTY, MERGED_SQUASH, IDLE)).toBe("salvage")
  })
})

// ── the 84f4c06 regression (PLAN.md §0.2) ───────────────────────────────

describe("gc — the 84f4c06 regression: an unmerged commit ahead of a merged PR must never be reclaimed", () => {
  it("classifies hold, and --apply (with or without --salvage-dirty) refuses to touch it", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    await execGit(repo, ["checkout", "-b", "docs-check-on-release"])
    await writeFile(join(repo, "a.txt"), "a\n")
    await execGit(repo, ["add", "a.txt"])
    await execGit(repo, ["commit", "-m", "commit that shipped in PR #271"])
    const mergedHead = await headSha(repo) // H — what the forge actually merged
    await writeFile(join(repo, "b.txt"), "b\n")
    await execGit(repo, ["add", "b.txt"])
    await execGit(repo, ["commit", "-m", "fix(release): confine docs-check reads to repo root"])
    const localTip = await headSha(repo) // T — the 84f4c06 stand-in, one commit ahead of the merge
    await execGit(repo, ["checkout", "main"])
    await writeFile(join(repo, "unrelated.txt"), "u\n")
    await execGit(repo, ["add", "unrelated.txt"])
    await execGit(repo, ["commit", "-m", "main moved on"])

    const wtPath = join(repo, "..", `docs-check-${Math.random().toString(36).slice(2)}`)
    cleanupPaths.push(wtPath)
    await addWorktree(repo, wtPath, [], "docs-check-on-release")

    const forge = new FakeForgeClient([pr({ number: 271, headRefOid: mergedHead, headRefName: "docs-check-on-release" })])
    const memo = new InMemoryVerdictMemoStore()

    const plan = await planGc({
      repoRoot: repo,
      repoName: "test-repo",
      forge,
      memo,
      defaultBranchRef: "main",
      now: FROZEN_NOW,
    })
    const entry = plan.find((e) => e.path === wtPath)
    expect(entry?.integration).toMatchObject({ state: "partial", pr: 271, aheadBy: 1 })
    expect(entry?.class).toBe("hold")

    for (const salvageDirty of [false, true]) {
      const outcomes = await applyGc(plan, {
        repoRoot: repo,
        repoName: "test-repo",
        forge,
        memo,
        defaultBranchRef: "main",
        salvageDirty,
        now: FROZEN_NOW,
      })
      const outcome = outcomes.find((o) => o.path === wtPath)
      expect(outcome?.result).toBe("held")
    }

    // Never removed: git still knows about it, the branch and its local
    // commit — the one that would have been destroyed — are both intact.
    const wtList = await execGit(repo, ["worktree", "list", "--porcelain"])
    expect(wtList.stdout).toContain(wtPath)
    expect(await headSha(repo, "docs-check-on-release")).toBe(localTip)
    expect(worktreeRemoveCalls()).toHaveLength(0)
  })
})

// ── the prunable regression: a worktree git already knows is dead ─────────
//
// Distinct from the orphan case below: here `git worktree list` still HAS a
// registration for the path — it just marks it `prunable` because the
// working directory itself is gone (removed by something other than `git
// worktree remove`/`prune`, e.g. `rm -rf` on the directory, or the external
// volume it lived on going away). `linkedWorktreesOf` therefore still hands
// this entry to `computeWorktreeStatus`, which spawns `git status
// --porcelain=v2 -C <gone path>` and gets `fatal: cannot change to '...':
// No such file or directory` (exit 128) — a thrown error that, before this
// fix, escaped `planGc`'s loop and took the whole plan down with it.

describe("gc — a worktree git already reports prunable must not crash the whole plan", () => {
  it("planGc must not throw when one linked worktree's directory has been deleted out from under git", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    await execGit(repo, ["checkout", "-b", "wt/session-liveness"])
    await execGit(repo, ["checkout", "main"])

    const deadPath = join(repo, "..", `dead-${Math.random().toString(36).slice(2)}`)
    await addWorktree(repo, deadPath, [], "wt/session-liveness")
    // Simulates exactly the reported failure: the directory vanishes without
    // `git worktree remove`/`prune` ever running — e.g. the external volume
    // it lived on going away, or a plain `rm -rf`.
    await rm(deadPath, { recursive: true, force: true })

    // Sanity check: git itself already calls this prunable, unprompted.
    const rawList = await execGit(repo, ["worktree", "list", "--porcelain"])
    expect(rawList.stdout).toContain("prunable gitdir file points to non-existent location")

    const forge = new UnreachableForgeClient("must not be called — a prunable entry is never classified via git status")
    const memo = new InMemoryVerdictMemoStore()

    // This is the regression: on main, this call throws
    // `git status --porcelain=v2 failed in <deadPath> (exit 128): fatal:
    // cannot change to '...': No such file or directory` instead of
    // returning a plan.
    const plan = await planGc({ repoRoot: repo, repoName: "test-repo", forge, memo, defaultBranchRef: "main", now: FROZEN_NOW })

    const entry = plan.find((e) => e.path === deadPath)
    expect(entry).toBeDefined()
    expect(entry?.class).toBe("reclaim")
    expect(entry?.reclaimReason).toBe("prunable")

    // The branch is unmerged (never touched main) — reclaiming this must
    // never take the `deleteBranch: true` path a normal reclaim does, since
    // nothing can be inspected on a directory that's already gone.
    const outcomes = await applyGc([entry!], { repoRoot: repo, repoName: "test-repo", forge, memo, defaultBranchRef: "main", now: FROZEN_NOW })
    const outcome = outcomes.find((o) => o.path === deadPath)
    expect(outcome?.result).toBe("reclaimed")

    // git's own registration is gone (the point of `git worktree prune`)...
    const listAfter = await execGit(repo, ["worktree", "list", "--porcelain"])
    expect(listAfter.stdout).not.toContain(deadPath)
    // ...but the branch survives. Deleting it would have been irreversible:
    // this branch was never merged to main.
    const branches = await execGit(repo, ["branch", "--list", "wt/session-liveness"])
    expect(branches.stdout.trim()).not.toBe("")
  })
})

// ── the 2026-07-15 incident: a fresh, zero-commit branch must never salvage ──

describe("gc — the 2026-07-15 incident: a fresh worktree with uncommitted work must never be reclaimed or salvaged", () => {
  it("reconstructs the exact shape that got a live worktree destroyed: `worktree new`'s branch (zero commits, tip == main), dirty tree", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)

    // Exactly what `worktree new` (#357) produces: a branch cut straight off
    // main with no commits of its own. `fix/blocked-latch-and-stop`'s tip
    // was `origin/main`'s own current commit (#369) — this is that shape.
    const wtPath = join(repo, "..", `fresh-${Math.random().toString(36).slice(2)}`)
    cleanupPaths.push(wtPath)
    await addWorktree(repo, wtPath, ["-b", "wt/fresh-incident"], "main")

    // The agent's in-flight work-in-progress — never committed.
    await writeFile(join(wtPath, "session-notes.md"), "17.5 KB of uncommitted work\n")

    const forge = new UnreachableForgeClient("must not be called — ancestry alone classifies this, and must never authorize salvage")
    const memo = new InMemoryVerdictMemoStore()
    const plan = await planGc({ repoRoot: repo, repoName: "test-repo", forge, memo, defaultBranchRef: "main", now: FROZEN_NOW })
    const entry = plan.find((e) => e.path === wtPath)
    expect(entry?.integration).toEqual({ state: "fresh", checkedAt: FROZEN_NOW() })
    expect(entry?.class).toBe("hold")

    for (const salvageDirty of [false, true]) {
      const outcomes = await applyGc(plan, {
        repoRoot: repo,
        repoName: "test-repo",
        forge,
        memo,
        defaultBranchRef: "main",
        salvageDirty,
        now: FROZEN_NOW,
      })
      const outcome = outcomes.find((o) => o.path === wtPath)
      expect(outcome?.result).toBe("held")
    }

    // Never touched, with or without --salvage-dirty: still on disk, still a
    // real worktree, the uncommitted file untouched.
    const wtList = await execGit(repo, ["worktree", "list", "--porcelain"])
    expect(wtList.stdout).toContain(wtPath)
    expect(await readFile(join(wtPath, "session-notes.md"), "utf8")).toBe("17.5 KB of uncommitted work\n")
    expect(worktreeRemoveCalls()).toHaveLength(0)
  })
})

// ── plans-only: a no-commit worktree whose only dirt is `.plans/` archives, not holds forever ──

describe("gc — plans-only worktrees (no commits of their own, dirt entirely under `.plans/`)", () => {
  it("fresh + idle + only `.plans/a.md` untracked plans as salvage, and --salvage-dirty archives (never discards) it", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    const wtPath = join(repo, "..", `plans-only-${Math.random().toString(36).slice(2)}`)
    cleanupPaths.push(wtPath)
    await addWorktree(repo, wtPath, ["-b", "wt/plans-only"], "main")
    await mkdir(join(wtPath, ".plans"), { recursive: true })
    await writeFile(join(wtPath, ".plans", "a.md"), "the plan\n")
    // An idle worktree: its dirt is as old as its index (a just-written file is "someone is in here").
    const aged = new Date(Date.now() - 61 * 60 * 1000)
    await utimes(join(wtPath, ".plans", "a.md"), aged, aged)

    const forge = new UnreachableForgeClient("must not be called — ancestry alone classifies a fresh branch")
    const memo = new InMemoryVerdictMemoStore()
    const plan = await planGc({ repoRoot: repo, repoName: "test-repo", forge, memo, defaultBranchRef: "main", now: FROZEN_NOW })
    const entry = plan.find((e) => e.path === wtPath)
    expect(entry?.integration).toEqual({ state: "fresh", checkedAt: FROZEN_NOW() })
    expect(entry?.class).toBe("salvage")

    const salvageRoot = await mkdtemp(join(tmpdir(), "wt-gc-plans-salvage-root-"))
    cleanupPaths.push(salvageRoot)
    const outcomes = await applyGc(plan, {
      repoRoot: repo,
      repoName: "test-repo",
      forge,
      memo,
      defaultBranchRef: "main",
      salvageDirty: true,
      salvageRoot,
      now: FROZEN_NOW,
    })
    const outcome = outcomes.find((o) => o.path === wtPath) as Extract<GcApplyOutcome, { result: "salvaged" }>
    expect(outcome?.result).toBe("salvaged")

    // The plan file is preserved in the snapshot, never discarded.
    const manifestRaw = await readFile(join(outcome.salvageDir, "MANIFEST.json"), "utf8")
    const manifest = JSON.parse(manifestRaw)
    expect(manifest.untrackedFiles).toEqual([".plans/a.md"])
    const copied = await readFile(join(outcome.salvageDir, "untracked", ".plans", "a.md"), "utf8")
    expect(copied).toBe("the plan\n")

    // Only after the snapshot exists is the worktree actually gone.
    const wtList = await execGit(repo, ["worktree", "list", "--porcelain"])
    expect(wtList.stdout).not.toContain(wtPath)
  })

  it("fresh + `.plans/a.md` AND a real source file holds — plans-only must be the worktree's ENTIRE dirt", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    const wtPath = join(repo, "..", `plans-mixed-${Math.random().toString(36).slice(2)}`)
    cleanupPaths.push(wtPath)
    await addWorktree(repo, wtPath, ["-b", "wt/plans-mixed"], "main")
    await mkdir(join(wtPath, ".plans"), { recursive: true })
    await writeFile(join(wtPath, ".plans", "a.md"), "the plan\n")
    await writeFile(join(wtPath, "x.ts"), "// real work in progress\n")

    const forge = new UnreachableForgeClient("must not be called — ancestry alone classifies a fresh branch")
    const memo = new InMemoryVerdictMemoStore()
    const plan = await planGc({ repoRoot: repo, repoName: "test-repo", forge, memo, defaultBranchRef: "main", now: FROZEN_NOW })
    const entry = plan.find((e) => e.path === wtPath)
    expect(entry?.class).toBe("hold")

    const outcomes = await applyGc(plan, {
      repoRoot: repo,
      repoName: "test-repo",
      forge,
      memo,
      defaultBranchRef: "main",
      salvageDirty: true,
      now: FROZEN_NOW,
    })
    expect(outcomes.find((o) => o.path === wtPath)?.result).toBe("held")
    const wtList = await execGit(repo, ["worktree", "list", "--porcelain"])
    expect(wtList.stdout).toContain(wtPath)
  })

  it("fresh + a live session in the worktree + only `.plans/` dirt holds — a live session always wins", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    const wtPath = join(repo, "..", `plans-live-${Math.random().toString(36).slice(2)}`)
    cleanupPaths.push(wtPath)
    await addWorktree(repo, wtPath, ["-b", "wt/plans-live"], "main")
    await mkdir(join(wtPath, ".plans"), { recursive: true })
    await writeFile(join(wtPath, ".plans", "a.md"), "the plan\n")

    const sessionsPath = join(repo, "..", `sessions-${Math.random().toString(36).slice(2)}.json`)
    cleanupPaths.push(sessionsPath)
    await writeFile(
      sessionsPath,
      JSON.stringify({ sessions: [{ id: "live-1", startedAt: "2026-07-15T00:00:00.000Z", status: "running", cwd: wtPath }] }),
    )

    const forge = new UnreachableForgeClient("must not be called — ancestry alone classifies a fresh branch")
    const memo = new InMemoryVerdictMemoStore()
    const plan = await planGc({
      repoRoot: repo,
      repoName: "test-repo",
      forge,
      memo,
      defaultBranchRef: "main",
      sessionsPath,
      now: FROZEN_NOW,
    })
    const entry = plan.find((e) => e.path === wtPath)
    expect(entry?.liveness?.state).toBe("sessions")
    expect(entry?.class).toBe("hold")
  })
})

// ── reclaim: the actual argv git receives ───────────────────────────────

describe("gc reclaim — the argv passed to git", () => {
  it("never contains --force when removing a reclaim-class worktree", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    await execGit(repo, ["checkout", "-b", "feat/reclaim-me"])
    await writeFile(join(repo, "a.txt"), "a\n")
    await execGit(repo, ["add", "a.txt"])
    await execGit(repo, ["commit", "-m", "feat commit"])
    await execGit(repo, ["checkout", "main"])
    await execGit(repo, ["merge", "--ff-only", "feat/reclaim-me"])

    const wtPath = join(repo, "..", `reclaim-${Math.random().toString(36).slice(2)}`)
    cleanupPaths.push(wtPath)
    await addWorktree(repo, wtPath, [], "feat/reclaim-me")

    const forge = new UnreachableForgeClient("must not be called — ancestry alone classifies this")
    const memo = new InMemoryVerdictMemoStore()
    const plan = await planGc({ repoRoot: repo, repoName: "test-repo", forge, memo, defaultBranchRef: "main", now: FROZEN_NOW })
    const entry = plan.find((e) => e.path === wtPath)
    expect(entry?.class).toBe("reclaim")

    spawnSpy.mockClear()
    const outcomes = await applyGc(plan, {
      repoRoot: repo,
      repoName: "test-repo",
      forge,
      memo,
      defaultBranchRef: "main",
      now: FROZEN_NOW,
    })
    const outcome = outcomes.find((o) => o.path === wtPath)
    expect(outcome?.result).toBe("reclaimed")

    // The strong invariant: git never received a `--force` argv on this
    // reclaim path (the removal may probe then rename instead, so the
    // assertion is "no forced call", not "at least one remove call").
    expect(forcedRemoveCalls()).toHaveLength(0)

    // Branch deletion only ever runs for merged(*) — this entry is exactly that.
    const branches = await execGit(repo, ["branch", "--list", "feat/reclaim-me"])
    expect(branches.stdout.trim()).toBe("")
  })

  it("a merged worktree with only gitignored files (node_modules) is still reclaim-class and removes without --force", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    await writeFile(join(repo, ".gitignore"), "node_modules\n")
    await execGit(repo, ["add", ".gitignore"])
    await execGit(repo, ["commit", "-m", "gitignore"])
    await execGit(repo, ["checkout", "-b", "feat/gitignored"])
    await writeFile(join(repo, "a.txt"), "a\n")
    await execGit(repo, ["add", "a.txt"])
    await execGit(repo, ["commit", "-m", "feat commit"])
    await execGit(repo, ["checkout", "main"])
    await execGit(repo, ["merge", "--ff-only", "feat/gitignored"])

    const wtPath = join(repo, "..", `gitignored-${Math.random().toString(36).slice(2)}`)
    cleanupPaths.push(wtPath)
    await addWorktree(repo, wtPath, [], "feat/gitignored")
    await mkdir(join(wtPath, "node_modules"), { recursive: true })
    await writeFile(join(wtPath, "node_modules", "dep.js"), "module.exports = 1\n")

    const forge = new UnreachableForgeClient("must not be called")
    const memo = new InMemoryVerdictMemoStore()
    const plan = await planGc({ repoRoot: repo, repoName: "test-repo", forge, memo, defaultBranchRef: "main", now: FROZEN_NOW })
    const entry = plan.find((e) => e.path === wtPath)
    expect(entry?.tree).toEqual({ state: "clean" })
    expect(entry?.class).toBe("reclaim")

    spawnSpy.mockClear()
    const outcomes = await applyGc(plan, {
      repoRoot: repo,
      repoName: "test-repo",
      forge,
      memo,
      defaultBranchRef: "main",
      now: FROZEN_NOW,
    })
    const outcome = outcomes.find((o) => o.path === wtPath)
    expect(outcome?.result).toBe("reclaimed")

    for (const call of worktreeRemoveCalls()) expect(call[1]).not.toContain("--force")

    const wtList = await execGit(repo, ["worktree", "list", "--porcelain"])
    expect(wtList.stdout).not.toContain(wtPath)
  })
})

// ── salvage: merged + dirty ──────────────────────────────────────────────

describe("gc salvage — a merged, dirty worktree", () => {
  // A GENUINE merge (forge-confirmed squash, not a local ff-merge): step 1's
  // ancestry check can't tell "real commits, fast-forwarded" from "never had
  // any commits of its own" apart (see `fresh` on `reconcileIntegration`), so
  // it never licenses salvage. Only a forge-confirmed `merged` does. Main
  // advances with an unrelated commit so the local ancestry check (step 1)
  // fails and the (fake) forge lookup actually runs.
  async function makeSquashMergedBranch(repo: string, branch: string): Promise<void> {
    await execGit(repo, ["checkout", "-b", branch])
    await writeFile(join(repo, "a.txt"), "a\n")
    await execGit(repo, ["add", "a.txt"])
    await execGit(repo, ["commit", "-m", "feat commit"])
    await execGit(repo, ["checkout", "main"])
    await writeFile(join(repo, "unrelated.txt"), "u\n")
    await execGit(repo, ["add", "unrelated.txt"])
    await execGit(repo, ["commit", "-m", "squash commit standing in for the PR merge"])
  }

  // Backdated well past `RECENT_WRITE_HOLD_WINDOW_MS` — realistic "leftover
  // scratch from a session that ended a while ago", not "written moments
  // ago", which is the other thing that holds instead of salvaging.
  async function backdate(path: string): Promise<void> {
    const longAgo = new Date(Date.now() - 60 * 60 * 1000)
    await utimes(path, longAgo, longAgo)
  }

  it("is left completely untouched without --salvage-dirty", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    await makeSquashMergedBranch(repo, "feat/salvage-me")
    const tip = await headSha(repo, "feat/salvage-me")

    const wtPath = join(repo, "..", `salvage-${Math.random().toString(36).slice(2)}`)
    cleanupPaths.push(wtPath)
    await addWorktree(repo, wtPath, [], "feat/salvage-me")
    await writeFile(join(wtPath, "scratch.txt"), "stray output\n")
    await backdate(join(wtPath, "scratch.txt"))

    const forge = new FakeForgeClient([pr({ number: 501, headRefOid: tip, headRefName: "feat/salvage-me" })])
    const memo = new InMemoryVerdictMemoStore()
    const plan = await planGc({ repoRoot: repo, repoName: "test-repo", forge, memo, defaultBranchRef: "main", now: FROZEN_NOW })
    const entry = plan.find((e) => e.path === wtPath)
    expect(entry?.integration).toMatchObject({ state: "merged", via: "squash" })
    expect(entry?.class).toBe("salvage")

    const outcomes = await applyGc(plan, {
      repoRoot: repo,
      repoName: "test-repo",
      forge,
      memo,
      defaultBranchRef: "main",
      salvageDirty: false,
      now: FROZEN_NOW,
    })
    const outcome = outcomes.find((o) => o.path === wtPath)
    expect(outcome?.result).toBe("skipped-dirty")

    const wtList = await execGit(repo, ["worktree", "list", "--porcelain"])
    expect(wtList.stdout).toContain(wtPath)
    expect(await readFile(join(wtPath, "scratch.txt"), "utf8")).toBe("stray output\n")
    expect(worktreeRemoveCalls()).toHaveLength(0)
  })

  it("with --salvage-dirty: the snapshot is written and durable before the worktree is removed", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    await makeSquashMergedBranch(repo, "feat/salvage-me-2")
    const tip = await headSha(repo, "feat/salvage-me-2")

    const wtPath = join(repo, "..", `salvage2-${Math.random().toString(36).slice(2)}`)
    cleanupPaths.push(wtPath)
    await addWorktree(repo, wtPath, [], "feat/salvage-me-2")
    await writeFile(join(wtPath, "README.md"), "edited\n") // modified tracked file
    await writeFile(join(wtPath, "scratch.txt"), "stray output\n") // untracked file
    await backdate(join(wtPath, "README.md"))
    await backdate(join(wtPath, "scratch.txt"))

    const salvageRoot = await mkdtemp(join(tmpdir(), "wt-gc-salvage-root-"))
    cleanupPaths.push(salvageRoot)

    const forge = new FakeForgeClient([pr({ number: 502, headRefOid: tip, headRefName: "feat/salvage-me-2" })])
    const memo = new InMemoryVerdictMemoStore()
    const plan = await planGc({ repoRoot: repo, repoName: "test-repo", forge, memo, defaultBranchRef: "main", now: FROZEN_NOW })
    const entry = plan.find((e) => e.path === wtPath)
    expect(entry?.class).toBe("salvage")

    const outcomes = await applyGc(plan, {
      repoRoot: repo,
      repoName: "test-repo",
      forge,
      memo,
      defaultBranchRef: "main",
      salvageDirty: true,
      salvageRoot,
      now: FROZEN_NOW,
    })
    const outcome = outcomes.find((o) => o.path === wtPath) as Extract<GcApplyOutcome, { result: "salvaged" }>
    expect(outcome?.result).toBe("salvaged")

    // The snapshot is complete: both the modified-tracked-file patch and the
    // untracked file were captured, per the manifest.
    const manifestRaw = await readFile(join(outcome.salvageDir, "MANIFEST.json"), "utf8")
    const manifest = JSON.parse(manifestRaw)
    expect(manifest.hasPatch).toBe(true)
    expect(manifest.untrackedFiles).toEqual(["scratch.txt"])
    const patch = await readFile(join(outcome.salvageDir, "changes.patch"), "utf8")
    expect(patch).toContain("edited")
    const copiedUntracked = await readFile(join(outcome.salvageDir, "untracked", "scratch.txt"), "utf8")
    expect(copiedUntracked).toBe("stray output\n")

    // Only after the snapshot exists is the worktree actually gone.
    const wtList = await execGit(repo, ["worktree", "list", "--porcelain"])
    expect(wtList.stdout).not.toContain(wtPath)
    const branches = await execGit(repo, ["branch", "--list", "feat/salvage-me-2"])
    expect(branches.stdout.trim()).toBe("")
  })

  it("a genuinely merged branch is still held, not salvaged, while its dirty scratch was written moments ago", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    await makeSquashMergedBranch(repo, "feat/salvage-me-3")
    const tip = await headSha(repo, "feat/salvage-me-3")

    const wtPath = join(repo, "..", `salvage3-${Math.random().toString(36).slice(2)}`)
    cleanupPaths.push(wtPath)
    await addWorktree(repo, wtPath, [], "feat/salvage-me-3")
    await writeFile(join(wtPath, "scratch.txt"), "still being written\n") // NOT backdated — written just now

    const forge = new FakeForgeClient([pr({ number: 503, headRefOid: tip, headRefName: "feat/salvage-me-3" })])
    const memo = new InMemoryVerdictMemoStore()
    // No `nowMs` override: planGc/applyGc default to the real clock, exactly
    // like production — this proves the guard fires without a test needing
    // to hand-tune "now" to line up with a frozen `checkedAt`.
    const plan = await planGc({ repoRoot: repo, repoName: "test-repo", forge, memo, defaultBranchRef: "main", now: FROZEN_NOW })
    const entry = plan.find((e) => e.path === wtPath)
    expect(entry?.integration).toMatchObject({ state: "merged", via: "squash" })
    expect(entry?.class).toBe("hold")

    const outcomes = await applyGc(plan, {
      repoRoot: repo,
      repoName: "test-repo",
      forge,
      memo,
      defaultBranchRef: "main",
      salvageDirty: true,
      now: FROZEN_NOW,
    })
    const outcome = outcomes.find((o) => o.path === wtPath)
    expect(outcome?.result).toBe("held")

    const wtList = await execGit(repo, ["worktree", "list", "--porcelain"])
    expect(wtList.stdout).toContain(wtPath)
    expect(worktreeRemoveCalls()).toHaveLength(0)
  })
})

// ── offline forge never licenses a guess ────────────────────────────────

describe("gc — an unreachable forge with no memo hit", () => {
  it("classifies unknown(offline) => hold, and --apply refuses to touch it even with --salvage-dirty", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    await execGit(repo, ["checkout", "-b", "feat/offline"])
    await writeFile(join(repo, "a.txt"), "a\n")
    await execGit(repo, ["add", "a.txt"])
    await execGit(repo, ["commit", "-m", "commit"])
    // main never advances past this branch's parent, so ancestry can't
    // resolve it either — the only path left is the (unreachable) forge.
    await execGit(repo, ["checkout", "main"])

    const wtPath = join(repo, "..", `offline-${Math.random().toString(36).slice(2)}`)
    cleanupPaths.push(wtPath)
    await addWorktree(repo, wtPath, [], "feat/offline")

    const forge = new UnreachableForgeClient("simulated network outage")
    const memo = new InMemoryVerdictMemoStore()
    const plan = await planGc({ repoRoot: repo, repoName: "test-repo", forge, memo, defaultBranchRef: "main", now: FROZEN_NOW })
    const entry = plan.find((e) => e.path === wtPath)
    expect(entry?.integration).toEqual({ state: "unknown", reason: "offline", checkedAt: FROZEN_NOW() })
    expect(entry?.class).toBe("hold")

    const outcomes = await applyGc(plan, {
      repoRoot: repo,
      repoName: "test-repo",
      forge,
      memo,
      defaultBranchRef: "main",
      salvageDirty: true,
      now: FROZEN_NOW,
    })
    const outcome = outcomes.find((o) => o.path === wtPath)
    expect(outcome?.result).toBe("held")

    const wtList = await execGit(repo, ["worktree", "list", "--porcelain"])
    expect(wtList.stdout).toContain(wtPath)
    expect(worktreeRemoveCalls()).toHaveLength(0)
  })
})

// ── apply-time re-check (layer 2): a stale plan must not license a stale removal ──

describe("gc apply — re-check immediately before touching anything", () => {
  it("aborts when the worktree's branch flips between plan and apply (the rendezvous-deploy branch-flip, PLAN.md §0.2)", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    await execGit(repo, ["checkout", "-b", "feat/reclaim-me"])
    await writeFile(join(repo, "a.txt"), "a\n")
    await execGit(repo, ["add", "a.txt"])
    await execGit(repo, ["commit", "-m", "feat commit"])
    await execGit(repo, ["checkout", "main"])
    await execGit(repo, ["merge", "--ff-only", "feat/reclaim-me"])

    // An unmerged branch the worktree will flip onto mid-session, standing in
    // for a live agent switching branches between the plan and the apply.
    await execGit(repo, ["checkout", "-b", "feat/still-in-flight"])
    await writeFile(join(repo, "wip.txt"), "wip\n")
    await execGit(repo, ["add", "wip.txt"])
    await execGit(repo, ["commit", "-m", "still in flight, unmerged"])
    await execGit(repo, ["checkout", "main"])

    const wtPath = join(repo, "..", `flip-${Math.random().toString(36).slice(2)}`)
    cleanupPaths.push(wtPath)
    await addWorktree(repo, wtPath, [], "feat/reclaim-me")

    const forge = new UnreachableForgeClient("must not be called for the fresh (ancestry-proven) branch")
    const memo = new InMemoryVerdictMemoStore()
    const plan = await planGc({ repoRoot: repo, repoName: "test-repo", forge, memo, defaultBranchRef: "main", now: FROZEN_NOW })
    const entry = plan.find((e) => e.path === wtPath)
    expect(entry?.class).toBe("reclaim")

    // The plan is now stale: the worktree flips onto the unmerged branch.
    await execGit(wtPath, ["checkout", "feat/still-in-flight"])

    spawnSpy.mockClear()
    const outcomes = await applyGc(plan, {
      repoRoot: repo,
      repoName: "test-repo",
      forge: new UnreachableForgeClient("offline — feat/still-in-flight has no memo entry either"),
      memo,
      defaultBranchRef: "main",
      now: FROZEN_NOW,
    })
    const outcome = outcomes.find((o) => o.path === wtPath) as Extract<GcApplyOutcome, { result: "aborted-reclassified" }>
    expect(outcome?.result).toBe("aborted-reclassified")
    expect(outcome.from).toBe("reclaim")
    expect(outcome.to).toBe("hold")

    // Never touched: still on disk, still known to git, still on the branch
    // it flipped to (nothing reverted it, nothing removed it).
    const wtList = await execGit(repo, ["worktree", "list", "--porcelain"])
    expect(wtList.stdout).toContain(wtPath)
    const currentBranch = await execGit(wtPath, ["rev-parse", "--abbrev-ref", "HEAD"])
    expect(currentBranch.stdout.trim()).toBe("feat/still-in-flight")
    expect(worktreeRemoveCalls()).toHaveLength(0)
  })
})

// ── the main worktree is never part of the plan ─────────────────────────

describe("gc plan — the main worktree is structurally excluded", () => {
  it("never appears in the plan, even though it's trivially fresh + clean", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    const forge = new UnreachableForgeClient("must not be called")
    const memo = new InMemoryVerdictMemoStore()
    const plan = await planGc({ repoRoot: repo, repoName: "test-repo", forge, memo, defaultBranchRef: "main", now: FROZEN_NOW })
    expect(plan.some((e) => e.path === repo)).toBe(false)
  })
})

// ── dep-bump reclaim exemption: a clean, unpushed, mechanical dep bump ──────
//
// The 47-worktree gc incident this exists for: a weekly `chore(deps): weekly
// minor/patch bump` re-run by a fresh session every time, never pushed,
// piling up as permanent `hold`s. These tests drive the same real-git-repo
// posture as the rest of this file — a bare `origin`, so branching straight
// off `origin/main` gets git's own automatic upstream tracking (no `push`
// involved), which is exactly the shape `unpushed` + `aheadBy` needs and
// exactly how this repo's own worktrees are provisioned (`worktree add -b
// <branch> <dir> origin/main`, verified against this very worktree's
// `git for-each-ref` upstream).

describe("gc — dep-bump reclaim exemption", () => {
  /** A repo with a real bare `origin` and `origin/main` established locally, so branching off it auto-tracks. */
  async function makeRepoWithOriginMain(): Promise<{ repo: string; origin: string }> {
    const repo = await makeRepo()
    const origin = await realpath(await mkdtemp(join(tmpdir(), "wt-gc-dep-bump-origin-")))
    await execGit(origin, ["init", "--bare", "-b", "main"])
    // `receive-pack` runs with the pusher's GIT_CONFIG_* env stripped, so the
    // vitest.setup.ts override can't reach it; disable auto-maintenance per repo.
    await execGit(origin, ["config", "maintenance.auto", "false"])
    await execGit(repo, ["remote", "add", "origin", origin])
    await execGit(repo, ["push", "origin", "main"])
    return { repo, origin }
  }

  /** Creates `branch` straight off `origin/main` (auto-tracked, per `branch.autoSetupMerge`) and attaches a worktree to it — no checkout in the main repo, so nothing conflicts. */
  async function addDepBumpWorktree(repo: string, branch: string): Promise<string> {
    await execGit(repo, ["branch", branch, "origin/main"])
    const wtPath = join(repo, "..", `dep-bump-${Math.random().toString(36).slice(2)}`)
    await execGit(repo, ["worktree", "add", wtPath, branch])
    await backdateIndex(wtPath)
    return wtPath
  }

  /** Writes `files` (relative paths) and commits them with `message`, inside the worktree itself. */
  async function commitInWorktree(
    wtPath: string,
    message: string,
    files: Record<string, string>,
  ): Promise<void> {
    for (const [relPath, content] of Object.entries(files)) {
      const abs = join(wtPath, relPath)
      await mkdir(dirname(abs), { recursive: true })
      await writeFile(abs, content)
    }
    await execGit(wtPath, ["add", "."])
    await execGit(wtPath, ["commit", "-m", message])
    await backdateIndex(wtPath)
  }

  async function planFor(repo: string, wtPath: string, forge: ForgeClient) {
    const memo = new InMemoryVerdictMemoStore()
    const plan = await planGc({
      repoRoot: repo,
      repoName: "test-repo",
      forge,
      memo,
      defaultBranchRef: "origin/main",
      now: FROZEN_NOW,
    })
    const entry = plan.find((e) => e.path === wtPath)
    return { plan, entry, memo }
  }

  it("a single chore(deps) commit touching only the lockfile + package.json reclaims", async () => {
    const { repo } = await makeRepoWithOriginMain()
    cleanupPaths.push(repo)
    const wtPath = await addDepBumpWorktree(repo, "wt/dep-bump-clean")
    cleanupPaths.push(wtPath)
    await commitInWorktree(wtPath, "chore(deps): weekly minor/patch bump", {
      "pnpm-lock.yaml": "lockfile v2\n",
      "package.json": '{"name":"root","version":"0.0.2"}\n',
    })

    const forge = new FakeForgeClient()
    const { plan, entry } = await planFor(repo, wtPath, forge)
    expect(entry?.integration).toMatchObject({ state: "unpushed", aheadBy: 1 })
    expect(entry?.tree).toEqual({ state: "clean" })
    expect(entry?.class).toBe("reclaim")
    expect(entry?.reclaimReason).toBe("dep-bump")

    spawnSpy.mockClear()
    const outcomes = await applyGc(plan, {
      repoRoot: repo,
      repoName: "test-repo",
      forge,
      memo: new InMemoryVerdictMemoStore(),
      defaultBranchRef: "origin/main",
      now: FROZEN_NOW,
    })
    const outcome = outcomes.find((o) => o.path === wtPath) as Extract<GcApplyOutcome, { result: "reclaimed" }>
    expect(outcome?.result).toBe("reclaimed")
    expect(outcome?.reclaimReason).toBe("dep-bump")
    for (const call of worktreeRemoveCalls()) expect(call[1]).not.toContain("--force")

    const wtList = await execGit(repo, ["worktree", "list", "--porcelain"])
    expect(wtList.stdout).not.toContain(wtPath)
  })

  it("several chore(deps)/fix(deps) commits with a clean cumulative diff reclaim", async () => {
    const { repo } = await makeRepoWithOriginMain()
    cleanupPaths.push(repo)
    const wtPath = await addDepBumpWorktree(repo, "wt/dep-bump-multi")
    cleanupPaths.push(wtPath)
    await commitInWorktree(wtPath, "chore(deps): weekly minor/patch bump", {
      "pnpm-lock.yaml": "lockfile v2\n",
    })
    await commitInWorktree(wtPath, "fix(deps-dev): bump vitest range", {
      "package.json": '{"name":"root","version":"0.0.2"}\n',
      "pnpm-lock.yaml": "lockfile v3\n",
    })

    const forge = new FakeForgeClient()
    const { entry } = await planFor(repo, wtPath, forge)
    expect(entry?.integration).toMatchObject({ state: "unpushed", aheadBy: 2 })
    expect(entry?.class).toBe("reclaim")
    expect(entry?.reclaimReason).toBe("dep-bump")
  })

  it("THE important one: a chore(deps)-titled commit that ALSO touches a .ts file holds, never reclaims", async () => {
    const { repo } = await makeRepoWithOriginMain()
    cleanupPaths.push(repo)
    const wtPath = await addDepBumpWorktree(repo, "wt/dep-bump-liar")
    cleanupPaths.push(wtPath)
    await commitInWorktree(wtPath, "chore(deps): weekly minor/patch bump", {
      "pnpm-lock.yaml": "lockfile v2\n",
      "package.json": '{"name":"root","version":"0.0.2"}\n',
      "src/sneaky.ts": "export const sneaky = true\n",
    })

    const forge = new FakeForgeClient()
    const { plan, entry } = await planFor(repo, wtPath, forge)
    expect(entry?.integration).toMatchObject({ state: "unpushed", aheadBy: 1 })
    expect(entry?.class).toBe("hold")
    expect(entry?.reclaimReason).toBeUndefined()

    spawnSpy.mockClear()
    const outcomes = await applyGc(plan, {
      repoRoot: repo,
      repoName: "test-repo",
      forge,
      memo: new InMemoryVerdictMemoStore(),
      defaultBranchRef: "origin/main",
      now: FROZEN_NOW,
    })
    const outcome = outcomes.find((o) => o.path === wtPath)
    expect(outcome?.result).toBe("held")
    expect(worktreeRemoveCalls()).toHaveLength(0)

    const wtList = await execGit(repo, ["worktree", "list", "--porcelain"])
    expect(wtList.stdout).toContain(wtPath)
    expect(await readFile(join(wtPath, "src", "sneaky.ts"), "utf8")).toBe("export const sneaky = true\n")
  })

  it("one non-bump commit among several bump commits holds — every commit must clear the bar", async () => {
    const { repo } = await makeRepoWithOriginMain()
    cleanupPaths.push(repo)
    const wtPath = await addDepBumpWorktree(repo, "wt/dep-bump-plus-feature")
    cleanupPaths.push(wtPath)
    await commitInWorktree(wtPath, "chore(deps): weekly minor/patch bump", {
      "pnpm-lock.yaml": "lockfile v2\n",
    })
    await commitInWorktree(wtPath, "feat: sneak a feature in behind the bump", {
      "package.json": '{"name":"root","version":"0.0.2"}\n',
    })

    const forge = new FakeForgeClient()
    const { entry } = await planFor(repo, wtPath, forge)
    expect(entry?.integration).toMatchObject({ state: "unpushed", aheadBy: 2 })
    expect(entry?.class).toBe("hold")
    expect(entry?.reclaimReason).toBeUndefined()
  })

  it("a dirty tree holds even when the sole unpushed commit is a clean dep bump", async () => {
    const { repo } = await makeRepoWithOriginMain()
    cleanupPaths.push(repo)
    const wtPath = await addDepBumpWorktree(repo, "wt/dep-bump-dirty")
    cleanupPaths.push(wtPath)
    await commitInWorktree(wtPath, "chore(deps): weekly minor/patch bump", {
      "pnpm-lock.yaml": "lockfile v2\n",
    })
    await writeFile(join(wtPath, "scratch.txt"), "still poking at it\n")

    const forge = new FakeForgeClient()
    const { entry } = await planFor(repo, wtPath, forge)
    expect(entry?.tree?.state).toBe("dirty")
    expect(entry?.class).toBe("hold")
    expect(entry?.reclaimReason).toBeUndefined()
  })

  it("an open PR holds even when every unpushed commit is a clean dep bump", async () => {
    const { repo } = await makeRepoWithOriginMain()
    cleanupPaths.push(repo)
    const branch = "wt/dep-bump-open-pr"
    const wtPath = await addDepBumpWorktree(repo, branch)
    cleanupPaths.push(wtPath)
    await commitInWorktree(wtPath, "chore(deps): weekly minor/patch bump", {
      "pnpm-lock.yaml": "lockfile v2\n",
    })
    const tip = await headSha(wtPath)

    const forge = new FakeForgeClient([pr({ number: 900, state: "open", merged: false, headRefOid: tip, headRefName: branch })])
    const { entry } = await planFor(repo, wtPath, forge)
    expect(entry?.integration).toMatchObject({ state: "open", pr: 900 })
    expect(entry?.class).toBe("hold")
    expect(entry?.reclaimReason).toBeUndefined()
  })

  it("non-regression: an ordinary unpushed feature commit still holds, exactly as before", async () => {
    const { repo } = await makeRepoWithOriginMain()
    cleanupPaths.push(repo)
    const wtPath = await addDepBumpWorktree(repo, "wt/ordinary-feature")
    cleanupPaths.push(wtPath)
    await commitInWorktree(wtPath, "feat: add the thing", {
      "src/thing.ts": "export const thing = 1\n",
    })

    const forge = new FakeForgeClient()
    const { plan, entry } = await planFor(repo, wtPath, forge)
    expect(entry?.integration).toMatchObject({ state: "unpushed", aheadBy: 1 })
    expect(entry?.class).toBe("hold")
    expect(entry?.reclaimReason).toBeUndefined()

    const outcomes = await applyGc(plan, {
      repoRoot: repo,
      repoName: "test-repo",
      forge,
      memo: new InMemoryVerdictMemoStore(),
      defaultBranchRef: "origin/main",
      now: FROZEN_NOW,
    })
    const outcome = outcomes.find((o) => o.path === wtPath)
    expect(outcome?.result).toBe("held")
  })
})

// ── orphan reclaim: an interrupted `git worktree remove` ───────────────────
//
// A `git worktree remove` that dies mid-delete erases `<repo>/.git/worktrees/
// <name>` but can leave the working directory (or part of it) behind on
// disk. Once that metadata is gone, `git worktree list` — and therefore
// `linkedWorktreesOf`, and therefore every classify/reclaim/salvage path
// above — has no way to ever see the directory again; it accumulates
// forever. This section drives the orphan scan directly, independent of (and
// never interfering with) the classify engine covered above.

describe("gc — orphan reclaim: an interrupted `git worktree remove`", () => {
  /** Simulates a `git worktree remove` that died mid-delete: erases only the
   *  git-side metadata (`<repo>/.git/worktrees/<name>`), leaving the working
   *  directory itself — and whatever files were in it — on disk. */
  async function simulateInterruptedRemove(wtPath: string): Promise<void> {
    const gitFile = await readFile(join(wtPath, ".git"), "utf8")
    const match = gitFile.match(/^gitdir:\s*(.+)$/m)
    if (!match?.[1]) throw new Error(`no gitdir pointer found in ${wtPath}/.git`)
    await rm(match[1].trim(), { recursive: true, force: true })
  }

  it("is invisible to git worktree list — and therefore to plain gc — once orphaned: the defect this section fixes", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    const worktreesRoot = await realpath(await mkdtemp(join(tmpdir(), "wt-gc-pool-")))
    cleanupPaths.push(worktreesRoot)

    await execGit(repo, ["checkout", "-b", "wt/orphan-invisible"])
    await execGit(repo, ["checkout", "main"])
    const wtPath = join(worktreesRoot, "orphan-invisible")
    await addWorktree(repo, wtPath, [], "wt/orphan-invisible")
    await writeFile(join(wtPath, "leftover.txt"), "still here\n")

    await simulateInterruptedRemove(wtPath)

    // Invisible to git itself — the exact blind spot `linkedWorktreesOf`
    // (and every existing classify/reclaim path) inherits.
    const linked = await listGitWorktrees(repo)
    expect(linked.some((w) => w.path === wtPath)).toBe(false)

    // Plain gc — no `worktreesRoot` passed — never sees it either, exactly
    // like every caller of `planGc` before this change.
    const forge = new UnreachableForgeClient("must not be called")
    const memo = new InMemoryVerdictMemoStore()
    const plainPlan = await planGc({ repoRoot: repo, repoName: "test-repo", forge, memo, defaultBranchRef: "main", now: FROZEN_NOW })
    expect(plainPlan.some((e) => e.path === wtPath)).toBe(false)

    // Still very much on disk, taking up space — the actual leak.
    expect(await readFile(join(wtPath, "leftover.txt"), "utf8")).toBe("still here\n")
  })

  it("shows up in a dry-run plan, distinctly marked, once worktreesRoot is scanned", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    const worktreesRoot = await realpath(await mkdtemp(join(tmpdir(), "wt-gc-pool-")))
    cleanupPaths.push(worktreesRoot)

    await execGit(repo, ["checkout", "-b", "wt/orphan-dry-run"])
    await execGit(repo, ["checkout", "main"])
    const wtPath = join(worktreesRoot, "orphan-dry-run")
    await addWorktree(repo, wtPath, [], "wt/orphan-dry-run")
    await simulateInterruptedRemove(wtPath)

    const forge = new UnreachableForgeClient("must not be called — an orphan never reaches classify")
    const memo = new InMemoryVerdictMemoStore()
    const plan = await planGc({
      repoRoot: repo,
      repoName: "test-repo",
      forge,
      memo,
      defaultBranchRef: "main",
      now: FROZEN_NOW,
      worktreesRoot,
    })
    const entry = plan.find((e) => e.path === wtPath)
    expect(entry?.orphan).toBe(true)
    expect(entry?.class).toBe("reclaim")
    expect(entry?.reclaimReason).toBe("orphan")

    // A dry run mutates nothing.
    expect((await stat(wtPath)).isDirectory()).toBe(true)
  })

  it("is removed on apply: true, and re-removing it afterward (already gone) is a harmless no-op", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    const worktreesRoot = await realpath(await mkdtemp(join(tmpdir(), "wt-gc-pool-")))
    cleanupPaths.push(worktreesRoot)

    await execGit(repo, ["checkout", "-b", "wt/orphan-apply"])
    await execGit(repo, ["checkout", "main"])
    const wtPath = join(worktreesRoot, "orphan-apply")
    await addWorktree(repo, wtPath, [], "wt/orphan-apply")
    await simulateInterruptedRemove(wtPath)

    const forge = new UnreachableForgeClient("must not be called")
    const memo = new InMemoryVerdictMemoStore()
    const plan = await planGc({
      repoRoot: repo,
      repoName: "test-repo",
      forge,
      memo,
      defaultBranchRef: "main",
      now: FROZEN_NOW,
      worktreesRoot,
    })
    const entry = plan.find((e) => e.path === wtPath)
    expect(entry?.orphan).toBe(true)

    const applyOptions = { repoRoot: repo, repoName: "test-repo", forge, memo, defaultBranchRef: "main", now: FROZEN_NOW }
    const outcomes = await applyGc(plan, applyOptions)
    const outcome = outcomes.find((o) => o.path === wtPath) as Extract<GcApplyOutcome, { result: "reclaimed" }>
    expect(outcome?.result).toBe("reclaimed")
    expect(outcome?.reclaimReason).toBe("orphan")
    await expect(stat(wtPath)).rejects.toThrow()

    // Idempotent: reclaiming the same (now-vanished) entry again is success, not an error.
    const outcomesAgain = await applyGc(plan, applyOptions)
    const outcomeAgain = outcomesAgain.find((o) => o.path === wtPath) as Extract<GcApplyOutcome, { result: "reclaimed" }>
    expect(outcomeAgain?.result).toBe("reclaimed")
    expect(outcomeAgain?.reclaimReason).toBe("orphan")
  })

  it("never removes a directory whose .git pointer doesn't resolve back to this repo's .git/worktrees/", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    const otherRepo = await makeRepo() // a different repo, standing in for "not ours"
    cleanupPaths.push(otherRepo)
    const worktreesRoot = await realpath(await mkdtemp(join(tmpdir(), "wt-gc-pool-")))
    cleanupPaths.push(worktreesRoot)

    // A worktree that genuinely belongs to `otherRepo`, sitting in the same
    // pool directory `repo`'s gc sweep will scan (plausible: bucket dirs
    // share one root, see `resolveWorktreesRoot`).
    await execGit(otherRepo, ["checkout", "-b", "wt/not-mine"])
    await execGit(otherRepo, ["checkout", "main"])
    const notMinePath = join(worktreesRoot, "not-mine")
    await addWorktree(otherRepo, notMinePath, [], "wt/not-mine")
    await simulateInterruptedRemove(notMinePath)

    // A plain directory with no `.git` pointer at all.
    const plainDir = join(worktreesRoot, "not-a-worktree-at-all")
    await mkdir(plainDir, { recursive: true })
    await writeFile(join(plainDir, "hello.txt"), "unrelated\n")

    const forge = new UnreachableForgeClient("must not be called")
    const memo = new InMemoryVerdictMemoStore()
    const plan = await planGc({
      repoRoot: repo,
      repoName: "test-repo",
      forge,
      memo,
      defaultBranchRef: "main",
      now: FROZEN_NOW,
      worktreesRoot,
    })
    expect(plan.some((e) => e.path === notMinePath)).toBe(false)
    expect(plan.some((e) => e.path === plainDir)).toBe(false)

    // Neither was ever a plan entry, so applying can't have touched them —
    // confirmed directly on disk too.
    expect((await stat(notMinePath)).isDirectory()).toBe(true)
    expect((await stat(plainDir)).isDirectory()).toBe(true)
  })

  it("never interferes with a real, still-registered dirty worktree — 9 modified tracked files stay held", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    const worktreesRoot = await realpath(await mkdtemp(join(tmpdir(), "wt-gc-pool-")))
    cleanupPaths.push(worktreesRoot)

    await execGit(repo, ["checkout", "-b", "wt/dirty-registered"])
    for (let i = 0; i < 9; i++) {
      await writeFile(join(repo, `f${i}.txt`), `v${i}\n`)
      await execGit(repo, ["add", `f${i}.txt`])
    }
    await execGit(repo, ["commit", "-m", "nine files"])
    await execGit(repo, ["checkout", "main"])

    const wtPath = join(worktreesRoot, "dirty-registered")
    await addWorktree(repo, wtPath, [], "wt/dirty-registered")
    for (let i = 0; i < 9; i++) {
      await writeFile(join(wtPath, `f${i}.txt`), `modified ${i}\n`)
    }

    const forge = new UnreachableForgeClient("offline — no memo entry, unpushed/unmerged branch")
    const memo = new InMemoryVerdictMemoStore()
    const plan = await planGc({
      repoRoot: repo,
      repoName: "test-repo",
      forge,
      memo,
      defaultBranchRef: "main",
      now: FROZEN_NOW,
      worktreesRoot,
    })
    const entry = plan.find((e) => e.path === wtPath)
    expect(entry?.orphan).toBeUndefined()
    expect(entry?.tree?.state).toBe("dirty")
    expect(entry?.class).toBe("hold")

    const outcomes = await applyGc(plan, {
      repoRoot: repo,
      repoName: "test-repo",
      forge,
      memo,
      defaultBranchRef: "main",
      salvageDirty: true,
      now: FROZEN_NOW,
    })
    const outcome = outcomes.find((o) => o.path === wtPath)
    expect(outcome?.result).toBe("held")

    const wtList = await execGit(repo, ["worktree", "list", "--porcelain"])
    expect(wtList.stdout).toContain(wtPath)
    expect(await readFile(join(wtPath, "f0.txt"), "utf8")).toBe("modified 0\n")
  })
})

// ── reclaimOneWorktree: exit-time auto-reclaim of a single worktree ────────
//
// The primitive `sessions.ts` calls (via the injected `WorktreeAutoReclaimer`
// port) when a policy-provisioned (implicit) session reaches a terminal
// state. Scoped to exactly one path — a session's own exit must never sweep
// or touch any OTHER worktree in the pool, even a reclaim-class one.

describe("reclaimOneWorktree — exit-time auto-reclaim, scoped to one worktree", () => {
  it("reclaims a merged, clean, idle worktree — exactly like applyGc's own reclaim path", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    await execGit(repo, ["checkout", "-b", "feat/exit-reclaim"])
    await writeFile(join(repo, "a.txt"), "a\n")
    await execGit(repo, ["add", "a.txt"])
    await execGit(repo, ["commit", "-m", "feat commit"])
    await execGit(repo, ["checkout", "main"])
    await execGit(repo, ["merge", "--ff-only", "feat/exit-reclaim"])

    const wtPath = join(repo, "..", `exit-reclaim-${Math.random().toString(36).slice(2)}`)
    cleanupPaths.push(wtPath)
    await addWorktree(repo, wtPath, [], "feat/exit-reclaim")

    const forge = new UnreachableForgeClient("must not be called — ancestry alone classifies this")
    const memo = new InMemoryVerdictMemoStore()
    const outcome = await reclaimOneWorktree(wtPath, {
      repoRoot: repo,
      repoName: "test-repo",
      forge,
      memo,
      defaultBranchRef: "main",
      now: FROZEN_NOW,
    })
    expect(outcome?.result).toBe("reclaimed")

    const wtList = await execGit(repo, ["worktree", "list", "--porcelain"])
    expect(wtList.stdout).not.toContain(wtPath)
  })

  it("leaves a dirty, unmerged worktree exactly as-is (held), never removing it", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    await execGit(repo, ["checkout", "-b", "feat/exit-hold"])
    await writeFile(join(repo, "a.txt"), "a\n")
    await execGit(repo, ["add", "a.txt"])
    await execGit(repo, ["commit", "-m", "feat commit"])
    await execGit(repo, ["checkout", "main"])

    const wtPath = join(repo, "..", `exit-hold-${Math.random().toString(36).slice(2)}`)
    cleanupPaths.push(wtPath)
    await addWorktree(repo, wtPath, [], "feat/exit-hold")
    await writeFile(join(wtPath, "scratch.txt"), "still working\n")

    const forge = new UnreachableForgeClient("offline — unpushed/unmerged, no memo entry")
    const memo = new InMemoryVerdictMemoStore()
    const outcome = await reclaimOneWorktree(wtPath, {
      repoRoot: repo,
      repoName: "test-repo",
      forge,
      memo,
      defaultBranchRef: "main",
      now: FROZEN_NOW,
    })
    expect(outcome?.result).toBe("held")

    const wtList = await execGit(repo, ["worktree", "list", "--porcelain"])
    expect(wtList.stdout).toContain(wtPath)
    expect(await readFile(join(wtPath, "scratch.txt"), "utf8")).toBe("still working\n")
  })

  it("never touches a DIFFERENT worktree in the same repo, even when it's also reclaim-class", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)

    await execGit(repo, ["checkout", "-b", "feat/exit-reclaim-target"])
    await writeFile(join(repo, "a.txt"), "a\n")
    await execGit(repo, ["add", "a.txt"])
    await execGit(repo, ["commit", "-m", "target commit"])
    await execGit(repo, ["checkout", "main"])
    await execGit(repo, ["merge", "--ff-only", "feat/exit-reclaim-target"])

    await execGit(repo, ["checkout", "-b", "feat/exit-reclaim-other"])
    await writeFile(join(repo, "b.txt"), "b\n")
    await execGit(repo, ["add", "b.txt"])
    await execGit(repo, ["commit", "-m", "other commit"])
    await execGit(repo, ["checkout", "main"])
    await execGit(repo, ["merge", "--ff-only", "feat/exit-reclaim-other"])

    const targetPath = join(repo, "..", `exit-target-${Math.random().toString(36).slice(2)}`)
    cleanupPaths.push(targetPath)
    await addWorktree(repo, targetPath, [], "feat/exit-reclaim-target")

    const otherPath = join(repo, "..", `exit-other-${Math.random().toString(36).slice(2)}`)
    cleanupPaths.push(otherPath)
    await addWorktree(repo, otherPath, [], "feat/exit-reclaim-other")

    const forge = new UnreachableForgeClient("must not be called")
    const memo = new InMemoryVerdictMemoStore()
    const outcome = await reclaimOneWorktree(targetPath, {
      repoRoot: repo,
      repoName: "test-repo",
      forge,
      memo,
      defaultBranchRef: "main",
      now: FROZEN_NOW,
    })
    expect(outcome?.result).toBe("reclaimed")

    // The OTHER reclaim-class worktree was never touched by this call.
    const wtList = await execGit(repo, ["worktree", "list", "--porcelain"])
    expect(wtList.stdout).not.toContain(targetPath)
    expect(wtList.stdout).toContain(otherPath)
  })

  it("returns null (not an error) when the path no longer names a linked worktree", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    const forge = new UnreachableForgeClient("must not be called")
    const memo = new InMemoryVerdictMemoStore()
    const outcome = await reclaimOneWorktree(join(repo, "..", "never-existed"), {
      repoRoot: repo,
      repoName: "test-repo",
      forge,
      memo,
      defaultBranchRef: "main",
      now: FROZEN_NOW,
    })
    expect(outcome).toBeNull()
  })
})

// ── protectedPaths: live-session-cwd protection ─────────────────────────
//
// Regression coverage for the 2026-08-22 incident: a running daemon
// session's own cwd (a worktree the session was actively using) classified
// `reclaim` and would have been deleted out from under it by the next
// `--apply` sweep. `classify`'s own liveness axis is snapshot-based
// (`computeLiveness`, status.ts) and depends on the caller passing a
// sessions snapshot that actually contains the session; `protectedPaths` is
// a second, independent belt-and-suspenders check a caller with a stronger
// source of truth (e.g. the daemon's live in-memory session registry) can
// use to hold a path unconditionally, regardless of what `classify`
// concludes.
describe("gc — protectedPaths: live-session-cwd protection", () => {
  it("matches a worktree listed through a link to the folder that holds the path", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "gc-protected-")))
    cleanupPaths.push(root)
    await mkdir(join(root, "real", "state"), { recursive: true })
    await symlink(join(root, "real"), join(root, "listed"))
    expect(isProtectedPath(join(root, "listed"), [join(root, "real", "state")])).toBe(true)
    expect(isProtectedPath(join(root, "listed", "state"), [join(root, "real", "other")])).toBe(false)
  })

  it("without protectedPaths: a merged, clean worktree is plain reclaim (the defect this section fixes)", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    await execGit(repo, ["checkout", "-b", "feat/protected-repro"])
    await writeFile(join(repo, "a.txt"), "a\n")
    await execGit(repo, ["add", "a.txt"])
    await execGit(repo, ["commit", "-m", "feat commit"])
    await execGit(repo, ["checkout", "main"])
    await execGit(repo, ["merge", "--ff-only", "feat/protected-repro"])

    const wtPath = join(repo, "..", `protected-repro-${Math.random().toString(36).slice(2)}`)
    cleanupPaths.push(wtPath)
    await addWorktree(repo, wtPath, [], "feat/protected-repro")

    const forge = new UnreachableForgeClient("must not be called — ancestry alone classifies this")
    const memo = new InMemoryVerdictMemoStore()
    const plan = await planGc({ repoRoot: repo, repoName: "test-repo", forge, memo, defaultBranchRef: "main", now: FROZEN_NOW })
    const entry = plan.find((e) => e.path === wtPath)
    expect(entry?.class).toBe("reclaim")
  })

  it("exact-match protectedPaths entry holds a worktree that would otherwise reclaim, and applyGc never removes it", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    await execGit(repo, ["checkout", "-b", "feat/protected-exact"])
    await writeFile(join(repo, "a.txt"), "a\n")
    await execGit(repo, ["add", "a.txt"])
    await execGit(repo, ["commit", "-m", "feat commit"])
    await execGit(repo, ["checkout", "main"])
    await execGit(repo, ["merge", "--ff-only", "feat/protected-exact"])

    const wtPath = join(repo, "..", `protected-exact-${Math.random().toString(36).slice(2)}`)
    cleanupPaths.push(wtPath)
    await addWorktree(repo, wtPath, [], "feat/protected-exact")

    const forge = new UnreachableForgeClient("must not be called — protection wins before classification runs")
    const memo = new InMemoryVerdictMemoStore()
    const plan = await planGc({
      repoRoot: repo,
      repoName: "test-repo",
      forge,
      memo,
      defaultBranchRef: "main",
      now: FROZEN_NOW,
      protectedPaths: [wtPath],
    })
    const entry = plan.find((e) => e.path === wtPath)
    expect(entry?.class).toBe("hold")
    expect(entry?.holdReason).toBe("live-session-cwd")

    const outcomes = await applyGc(plan, {
      repoRoot: repo,
      repoName: "test-repo",
      forge,
      memo,
      defaultBranchRef: "main",
      now: FROZEN_NOW,
      protectedPaths: [wtPath],
    })
    const outcome = outcomes.find((o) => o.path === wtPath)
    expect(outcome?.result).toBe("held")

    const wtList = await execGit(repo, ["worktree", "list", "--porcelain"])
    expect(wtList.stdout).toContain(wtPath)
  })

  it("a session cwd that's a SUBDIRECTORY of the worktree also holds it", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    await execGit(repo, ["checkout", "-b", "feat/protected-subdir"])
    await writeFile(join(repo, "a.txt"), "a\n")
    await execGit(repo, ["add", "a.txt"])
    await execGit(repo, ["commit", "-m", "feat commit"])
    await execGit(repo, ["checkout", "main"])
    await execGit(repo, ["merge", "--ff-only", "feat/protected-subdir"])

    const wtPath = join(repo, "..", `protected-subdir-${Math.random().toString(36).slice(2)}`)
    cleanupPaths.push(wtPath)
    await addWorktree(repo, wtPath, [], "feat/protected-subdir")
    const sessionCwd = join(wtPath, "packages", "app")

    const forge = new UnreachableForgeClient("must not be called")
    const memo = new InMemoryVerdictMemoStore()
    const plan = await planGc({
      repoRoot: repo,
      repoName: "test-repo",
      forge,
      memo,
      defaultBranchRef: "main",
      now: FROZEN_NOW,
      protectedPaths: [sessionCwd],
    })
    const entry = plan.find((e) => e.path === wtPath)
    expect(entry?.class).toBe("hold")
    expect(entry?.holdReason).toBe("live-session-cwd")
  })

  it("a sibling path that merely shares a string prefix is NOT protected (/a/b vs /a/bc)", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    await execGit(repo, ["checkout", "-b", "feat/protected-sibling"])
    await writeFile(join(repo, "a.txt"), "a\n")
    await execGit(repo, ["add", "a.txt"])
    await execGit(repo, ["commit", "-m", "feat commit"])
    await execGit(repo, ["checkout", "main"])
    await execGit(repo, ["merge", "--ff-only", "feat/protected-sibling"])

    const wtPath = join(repo, "..", `protected-sibling-${Math.random().toString(36).slice(2)}`)
    cleanupPaths.push(wtPath)
    await addWorktree(repo, wtPath, [], "feat/protected-sibling")
    // Shares wtPath as a literal string prefix but is a DIFFERENT directory
    // (no path-separator boundary) — must never be treated as "inside" wtPath.
    const unrelatedSibling = `${wtPath}-other`

    const forge = new UnreachableForgeClient("must not be called — ancestry alone classifies this")
    const memo = new InMemoryVerdictMemoStore()
    const plan = await planGc({
      repoRoot: repo,
      repoName: "test-repo",
      forge,
      memo,
      defaultBranchRef: "main",
      now: FROZEN_NOW,
      protectedPaths: [unrelatedSibling],
    })
    const entry = plan.find((e) => e.path === wtPath)
    expect(entry?.class).toBe("reclaim")
  })

  it("protects an orphan entry too, and applyGc leaves it on disk instead of removing it", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    const worktreesRoot = await realpath(await mkdtemp(join(tmpdir(), "wt-gc-pool-")))
    cleanupPaths.push(worktreesRoot)

    await execGit(repo, ["checkout", "-b", "wt/orphan-protected"])
    await execGit(repo, ["checkout", "main"])
    const wtPath = join(worktreesRoot, "orphan-protected")
    await addWorktree(repo, wtPath, [], "wt/orphan-protected")
    const gitFile = await readFile(join(wtPath, ".git"), "utf8")
    const match = gitFile.match(/^gitdir:\s*(.+)$/m)
    if (!match?.[1]) throw new Error(`no gitdir pointer found in ${wtPath}/.git`)
    await rm(match[1].trim(), { recursive: true, force: true })

    const forge = new UnreachableForgeClient("must not be called — an orphan never reaches classify")
    const memo = new InMemoryVerdictMemoStore()
    const plan = await planGc({
      repoRoot: repo,
      repoName: "test-repo",
      forge,
      memo,
      defaultBranchRef: "main",
      now: FROZEN_NOW,
      worktreesRoot,
      protectedPaths: [wtPath],
    })
    const entry = plan.find((e) => e.path === wtPath)
    expect(entry?.class).toBe("hold")
    expect(entry?.holdReason).toBe("live-session-cwd")
    expect(entry?.orphan).toBeFalsy()

    const outcomes = await applyGc(plan, {
      repoRoot: repo,
      repoName: "test-repo",
      forge,
      memo,
      defaultBranchRef: "main",
      now: FROZEN_NOW,
      protectedPaths: [wtPath],
    })
    const outcome = outcomes.find((o) => o.path === wtPath)
    expect(outcome?.result).toBe("held")
    expect((await stat(wtPath)).isDirectory()).toBe(true)
  })

  it("TOCTOU: applyGc refuses to remove a protected path even when the PLAN was built without protectedPaths (stale plan)", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    await execGit(repo, ["checkout", "-b", "feat/protected-toctou"])
    await writeFile(join(repo, "a.txt"), "a\n")
    await execGit(repo, ["add", "a.txt"])
    await execGit(repo, ["commit", "-m", "feat commit"])
    await execGit(repo, ["checkout", "main"])
    await execGit(repo, ["merge", "--ff-only", "feat/protected-toctou"])

    const wtPath = join(repo, "..", `protected-toctou-${Math.random().toString(36).slice(2)}`)
    cleanupPaths.push(wtPath)
    await addWorktree(repo, wtPath, [], "feat/protected-toctou")

    const forge = new UnreachableForgeClient("must not be called")
    const memo = new InMemoryVerdictMemoStore()
    // Plan built with no knowledge of protection at all — the stale-plan shape.
    const plan = await planGc({ repoRoot: repo, repoName: "test-repo", forge, memo, defaultBranchRef: "main", now: FROZEN_NOW })
    const entry = plan.find((e) => e.path === wtPath)
    expect(entry?.class).toBe("reclaim")

    // By apply time, a session has started using this cwd — passed only here.
    const outcomes = await applyGc(plan, {
      repoRoot: repo,
      repoName: "test-repo",
      forge,
      memo,
      defaultBranchRef: "main",
      now: FROZEN_NOW,
      protectedPaths: [wtPath],
    })
    const outcome = outcomes.find((o) => o.path === wtPath)
    expect(outcome?.result).toBe("aborted-reclassified")
    expect(outcome && "to" in outcome ? outcome.to : undefined).toBe("hold")

    const wtList = await execGit(repo, ["worktree", "list", "--porcelain"])
    expect(wtList.stdout).toContain(wtPath)
  })
})

// ── lessons folded in from the branch-hygiene maintenance pass ──────────

describe("gc — noise allowlist, lock-free status, in-base promotion", () => {
  async function wt(repo: string, name: string, commitish: string, opts: readonly string[] = []): Promise<string> {
    const wtPath = join(repo, "..", `${name}-${Math.random().toString(36).slice(2)}`)
    cleanupPaths.push(wtPath)
    await addWorktree(repo, wtPath, opts, commitish)
    return wtPath
  }

  it("a merged worktree whose only dirt is noise reclaims, removed WITHOUT --force", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    await mkdir(join(repo, ".opencode"), { recursive: true })
    await writeFile(join(repo, ".opencode", "package-lock.json"), "{}\n")
    await execGit(repo, ["add", ".opencode/package-lock.json"])
    await execGit(repo, ["commit", "-m", "tracked tool lockfile"])
    const wtPath = await wt(repo, "noise", "main", ["-b", "wt/noise"])
    await writeFile(join(wtPath, ".opencode", "package-lock.json"), '{"churn":true}\n') // tracked, modified
    await writeFile(join(wtPath, "scratch.log"), "x\n") // untracked noise, via an explicit list below
    await new Promise((r) => setTimeout(r, 5))

    const forge = new UnreachableForgeClient("offline")
    const memo = new InMemoryVerdictMemoStore()
    const noisePaths = [".opencode/package-lock.json", "scratch.log"]
    const plan = await planGc({ repoRoot: repo, repoName: "test-repo", forge, memo, defaultBranchRef: "main", now: FROZEN_NOW, noisePaths })
    const entry = plan.find((e) => e.path === wtPath)
    expect(entry?.tree).toEqual({ state: "clean", noise: [".opencode/package-lock.json", "scratch.log"] })
    expect(entry?.class).toBe("reclaim")

    // Without the allowlist the same tree is dirty and never reclaims.
    const strict = await planGc({ repoRoot: repo, repoName: "test-repo", forge, memo, defaultBranchRef: "main", now: FROZEN_NOW, noisePaths: [] })
    expect(strict.find((e) => e.path === wtPath)?.class).toBe("hold")

    const outcomes = await applyGc(plan, { repoRoot: repo, repoName: "test-repo", forge, memo, defaultBranchRef: "main", now: FROZEN_NOW, noisePaths })
    expect(outcomes.find((o) => o.path === wtPath)?.result).toBe("reclaimed")
    // Same strong invariant as the argv test above: noise-path cleanup +
    // removal (probe → rename → prune, or a tolerated-dirt fallback) must
    // never send `--force` to git.
    expect(forcedRemoveCalls()).toHaveLength(0)
  })

  it("the default allowlist covers .opencode/package-lock.json only", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    const wtPath = await wt(repo, "noise-default", "main", ["-b", "wt/noise-default"])
    await mkdir(join(wtPath, ".opencode"), { recursive: true })
    await writeFile(join(wtPath, ".opencode", "package-lock.json"), "{}\n") // untracked noise
    const plan = await planGc({
      repoRoot: repo,
      repoName: "test-repo",
      forge: new UnreachableForgeClient("offline"),
      memo: new InMemoryVerdictMemoStore(),
      defaultBranchRef: "main",
      now: FROZEN_NOW,
    })
    expect(plan.find((e) => e.path === wtPath)).toMatchObject({ class: "reclaim", tree: { state: "clean" } })
  })

  it("status reads never take optional locks (a read must not rewrite a live worktree's index)", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    await wt(repo, "locks", "main", ["-b", "wt/locks"])
    spawnSpy.mockClear()
    await planGc({ repoRoot: repo, repoName: "test-repo", forge: new UnreachableForgeClient("x"), memo: new InMemoryVerdictMemoStore(), defaultBranchRef: "main" })
    const statusCalls = spawnSpy.mock.calls.filter((c) => c[0] === "git" && Array.isArray(c[1]) && c[1].includes("status"))
    expect(statusCalls.length).toBeGreaterThan(0)
    for (const call of statusCalls) expect(call[1][0]).toBe("--no-optional-locks")
  })

  it("a clean worktree whose branch is squash-merged by content (no merged PR) reclaims as squash-merged", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    await execGit(repo, ["checkout", "-b", "feat/landed-elsewhere"])
    await writeFile(join(repo, "a.txt"), "a\n")
    await execGit(repo, ["add", "a.txt"])
    await execGit(repo, ["commit", "-m", "feat"])
    await execGit(repo, ["checkout", "main"])
    await writeFile(join(repo, "a.txt"), "a\n")
    await execGit(repo, ["add", "a.txt"])
    await execGit(repo, ["commit", "-m", "landed via another PR"])
    const wtPath = await wt(repo, "landed", "feat/landed-elsewhere")

    const forge = new FakeForgeClient() // forge knows no PR for it → local-only
    const memo = new InMemoryVerdictMemoStore()
    const plan = await planGc({ repoRoot: repo, repoName: "test-repo", forge, memo, defaultBranchRef: "main", now: FROZEN_NOW })
    const entry = plan.find((e) => e.path === wtPath)
    expect(entry?.integration?.state).toBe("local-only")
    expect(entry).toMatchObject({ class: "reclaim", reclaimReason: "squash-merged" })

    const outcomes = await applyGc(plan, { repoRoot: repo, repoName: "test-repo", forge, memo, defaultBranchRef: "main", now: FROZEN_NOW })
    expect(outcomes.find((o) => o.path === wtPath)).toMatchObject({ result: "reclaimed", reclaimReason: "squash-merged" })
  })

  it("real unlanded work still holds, and an open PR is never promoted", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    await execGit(repo, ["checkout", "-b", "feat/real-work"])
    await writeFile(join(repo, "unique.ts"), "export {}\n")
    await execGit(repo, ["add", "unique.ts"])
    await execGit(repo, ["commit", "-m", "real work"])
    const tip = await headSha(repo)
    await execGit(repo, ["checkout", "main"])
    const wtPath = await wt(repo, "real", "feat/real-work")

    const memo = new InMemoryVerdictMemoStore()
    const plan = await planGc({ repoRoot: repo, repoName: "test-repo", forge: new FakeForgeClient(), memo, defaultBranchRef: "main", now: FROZEN_NOW })
    expect(plan.find((e) => e.path === wtPath)?.class).toBe("hold")

    // Same branch, content fully in base, but an open PR: still hold.
    await writeFile(join(repo, "unique.ts"), "export {}\n")
    await execGit(repo, ["add", "unique.ts"])
    await execGit(repo, ["commit", "-m", "base has it too"])
    const openForge = new FakeForgeClient([pr({ number: 9, headRefOid: tip, state: "open", merged: false, mergedAt: null })])
    const plan2 = await planGc({ repoRoot: repo, repoName: "test-repo", forge: openForge, memo, defaultBranchRef: "main", now: FROZEN_NOW })
    const e2 = plan2.find((e) => e.path === wtPath)
    expect(e2?.integration?.state).toBe("open")
    expect(e2?.class).toBe("hold")
  })
})

describe("gc — the wider default noise list (lockfile + launch.json churn)", () => {
  it("a merged worktree whose only dirt is lockfile churn plans as reclaim; a real source edit stays salvage", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    // A tracked root lockfile, so the noise path is a tracked restore-to-HEAD, not a delete.
    await writeFile(join(repo, "pnpm-lock.yaml"), "lockfileVersion: '1.0'\n")
    await execGit(repo, ["add", "pnpm-lock.yaml"])
    await execGit(repo, ["commit", "-m", "add lockfile"])
    await execGit(repo, ["checkout", "-b", "wt/lock-noise"])
    await writeFile(join(repo, "a.txt"), "a\n")
    await execGit(repo, ["add", "a.txt"])
    await execGit(repo, ["commit", "-m", "feat"])
    const tip = await headSha(repo)
    await execGit(repo, ["checkout", "main"])
    const wtPath = join(repo, "..", `lock-noise-${Math.random().toString(36).slice(2)}`)
    cleanupPaths.push(wtPath)
    await addWorktree(repo, wtPath, [], "wt/lock-noise")

    // The forge confirms the branch tip itself was merged (squash: PR head == tip).
    const forge = new FakeForgeClient([pr({ number: 42, headRefOid: tip, headRefName: "wt/lock-noise" })])
    const memo = new InMemoryVerdictMemoStore()
    const gcInput = {
      repoRoot: repo,
      repoName: "test-repo",
      forge,
      memo,
      defaultBranchRef: "main",
      now: FROZEN_NOW,
    }

    await writeFile(join(wtPath, "pnpm-lock.yaml"), "churn\n") // tracked, modified noise
    await writeFile(join(wtPath, "package-lock.json"), "{}\n") // untracked noise
    const plan = await planGc(gcInput)
    const entry = plan.find((e) => e.path === wtPath)
    expect(entry?.class).toBe("reclaim")

    // One real source edit on top: no longer noise-only → salvage (merged + dirty).
    await writeFile(join(wtPath, "a.txt"), "edited\n")
    // Backdate every dirty path (the newest-mtime scan includes the noise
    // paths too) past the recent-write hold window, so the test isolates the
    // noise rule, not the RECENT_WRITE_HOLD_WINDOW_MS guard.
    const oldTime = new Date(Date.now() - 60 * 60_000)
    for (const p of ["pnpm-lock.yaml", "package-lock.json", "a.txt"]) {
      await utimes(join(wtPath, p), oldTime, oldTime)
    }
    const plan2 = await planGc(gcInput)
    expect(plan2.find((e) => e.path === wtPath)?.class).toBe("salvage")
  })
})

describe("gc — recent-activity guard (git index mtime)", () => {
  /**
   * Merged + clean + idle: the shape every test below starts from `reclaim`
   * on, so each test perturbs exactly one thing (the index mtime, or the
   * `activeMinutes` knob) and nothing else. `addWorktree` ages the index past
   * the default window — tests that need a "someone is in there right now"
   * index put it back to the present themselves.
   */
  async function mergedCleanWorktree(label: string): Promise<{ repo: string; wtPath: string }> {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    await execGit(repo, ["checkout", "-b", `feat/recent-${label}`])
    await writeFile(join(repo, "a.txt"), "a\n")
    await execGit(repo, ["add", "a.txt"])
    await execGit(repo, ["commit", "-m", "feat commit"])
    await execGit(repo, ["checkout", "main"])
    await execGit(repo, ["merge", "--ff-only", `feat/recent-${label}`])
    const wtPath = join(repo, "..", `recent-${label}-${Math.random().toString(36).slice(2)}`)
    cleanupPaths.push(wtPath)
    await addWorktree(repo, wtPath, [], `feat/recent-${label}`)
    return { repo, wtPath }
  }

  async function stillRegistered(repo: string, wtPath: string): Promise<boolean> {
    const wtList = await execGit(repo, ["worktree", "list", "--porcelain"])
    return wtList.stdout.includes(wtPath)
  }

  it("a just-touched worktree plans as hold/recent-activity, and applyGc reports held — never reclaimed", async () => {
    const { repo, wtPath } = await mergedCleanWorktree("fresh")
    // `git worktree add` wrote the index moments ago: "someone is in there".
    await backdateIndex(wtPath, 0)

    const forge = new UnreachableForgeClient("must not be called — the hold wins before classification runs")
    const memo = new InMemoryVerdictMemoStore()
    const gcInput = { repoRoot: repo, repoName: "test-repo", forge, memo, defaultBranchRef: "main", now: FROZEN_NOW }
    const plan = await planGc(gcInput)
    const entry = plan.find((e) => e.path === wtPath)
    expect(entry?.class).toBe("hold")
    expect(entry?.holdReason).toBe("recent-activity")

    // Even with --salvage-dirty (the most aggressive apply mode), a hold
    // entry is never touched.
    const outcomes = await applyGc(plan, { ...gcInput, salvageDirty: true })
    const outcome = outcomes.find((o) => o.path === wtPath) as Extract<GcApplyOutcome, { result: "held" }>
    expect(outcome?.result).toBe("held")
    expect(outcome?.holdReason).toBe("recent-activity")
    expect(await stillRegistered(repo, wtPath)).toBe(true)
    expect(worktreeRemoveCalls()).toHaveLength(0)
  })

  it("a dirty worktree with a just-touched index is held, never salvaged, even with --salvage-dirty", async () => {
    const { repo, wtPath } = await mergedCleanWorktree("dirty")
    await writeFile(join(wtPath, "scratch.txt"), "unmerged scratch\n")
    await backdateIndex(wtPath, 0)

    const forge = new UnreachableForgeClient("must not be called — the hold wins before classification runs")
    const memo = new InMemoryVerdictMemoStore()
    const gcInput = { repoRoot: repo, repoName: "test-repo", forge, memo, defaultBranchRef: "main", now: FROZEN_NOW }
    const plan = await planGc(gcInput)
    const entry = plan.find((e) => e.path === wtPath)
    expect(entry?.class).toBe("hold")
    expect(entry?.holdReason).toBe("recent-activity")

    const outcomes = await applyGc(plan, { ...gcInput, salvageDirty: true })
    const outcome = outcomes.find((o) => o.path === wtPath) as Extract<GcApplyOutcome, { result: "held" }>
    expect(outcome?.result).toBe("held")
    expect(outcome?.holdReason).toBe("recent-activity")
    expect(await readFile(join(wtPath, "scratch.txt"), "utf8")).toBe("unmerged scratch\n")
    expect(await stillRegistered(repo, wtPath)).toBe(true)
    expect(worktreeRemoveCalls()).toHaveLength(0)
  })

  it("an index older than the window is plain reclaim, and applyGc removes it", async () => {
    const { repo, wtPath } = await mergedCleanWorktree("idle")
    const forge = new UnreachableForgeClient("must not be called — ancestry alone classifies this")
    const memo = new InMemoryVerdictMemoStore()
    const gcInput = { repoRoot: repo, repoName: "test-repo", forge, memo, defaultBranchRef: "main", now: FROZEN_NOW }
    const plan = await planGc(gcInput)
    const entry = plan.find((e) => e.path === wtPath)
    expect(entry?.class).toBe("reclaim")
    expect(entry?.holdReason).toBeUndefined()

    const outcomes = await applyGc(plan, gcInput)
    const outcome = outcomes.find((o) => o.path === wtPath) as Extract<GcApplyOutcome, { result: "reclaimed" }>
    expect(outcome?.result).toBe("reclaimed")
    expect(await stillRegistered(repo, wtPath)).toBe(false)
  })

  it("activeMinutes: 0 disables the guard — a just-touched worktree reclaims anyway", async () => {
    const { repo, wtPath } = await mergedCleanWorktree("disabled")
    await backdateIndex(wtPath, 0)

    const forge = new UnreachableForgeClient("must not be called — ancestry alone classifies this")
    const memo = new InMemoryVerdictMemoStore()
    const gcInput = { repoRoot: repo, repoName: "test-repo", forge, memo, defaultBranchRef: "main", now: FROZEN_NOW }
    const plan = await planGc({ ...gcInput, activeMinutes: 0 })
    const entry = plan.find((e) => e.path === wtPath)
    expect(entry?.class).toBe("reclaim")
    expect(entry?.holdReason).toBeUndefined()

    const outcomes = await applyGc(plan, { ...gcInput, activeMinutes: 0 })
    expect(outcomes.find((o) => o.path === wtPath)?.result).toBe("reclaimed")
    expect(await stillRegistered(repo, wtPath)).toBe(false)
  })

  it("activeMinutes is a real window: 61-min-old index holds under 120, reclaims under 5", async () => {
    const { repo, wtPath } = await mergedCleanWorktree("window")
    const forge = new UnreachableForgeClient("must not be called — the hold wins before classification runs")
    const memo = new InMemoryVerdictMemoStore()
    const gcInput = { repoRoot: repo, repoName: "test-repo", forge, memo, defaultBranchRef: "main", now: FROZEN_NOW }

    const tooWide = await planGc({ ...gcInput, activeMinutes: 120 })
    expect(tooWide.find((e) => e.path === wtPath)?.class).toBe("hold")
    expect(tooWide.find((e) => e.path === wtPath)?.holdReason).toBe("recent-activity")

    const narrowEnough = await planGc({ ...gcInput, activeMinutes: 5 })
    expect(narrowEnough.find((e) => e.path === wtPath)?.class).toBe("reclaim")
  })

  it("TOCTOU: the index is touched between plan and apply — aborted-reclassified to hold, worktree untouched", async () => {
    const { repo, wtPath } = await mergedCleanWorktree("toctou")
    const memo = new InMemoryVerdictMemoStore()
    const planForge = new UnreachableForgeClient("must not be called — ancestry alone classifies this")
    const plan = await planGc({ repoRoot: repo, repoName: "test-repo", forge: planForge, memo, defaultBranchRef: "main", now: FROZEN_NOW })
    expect(plan.find((e) => e.path === wtPath)?.class).toBe("reclaim")

    // The plan is now stale: someone starts working in the worktree.
    await backdateIndex(wtPath, 0)

    spawnSpy.mockClear()
    const outcomes = await applyGc(plan, {
      repoRoot: repo,
      repoName: "test-repo",
      forge: new UnreachableForgeClient("must not be called — the hold wins before classification runs"),
      memo,
      defaultBranchRef: "main",
      now: FROZEN_NOW,
    })
    const outcome = outcomes.find((o) => o.path === wtPath) as Extract<GcApplyOutcome, { result: "aborted-reclassified" }>
    expect(outcome?.result).toBe("aborted-reclassified")
    expect(outcome.from).toBe("reclaim")
    expect(outcome.to).toBe("hold")
    expect(outcome.holdReason).toBe("recent-activity")
    expect(await stillRegistered(repo, wtPath)).toBe(true)
    expect(worktreeRemoveCalls()).toHaveLength(0)
  })
})

// ── detached HEAD: reclaimed only when its sha is proven in base ─────────

describe("gc — a detached HEAD is an anonymous branch: reclaimed only when proven in base", () => {
  async function detachedWt(repo: string, commitish: string): Promise<string> {
    const wtPath = join(repo, "..", `detached-${Math.random().toString(36).slice(2)}`)
    cleanupPaths.push(wtPath)
    await addWorktree(repo, wtPath, ["--detach"], commitish)
    return wtPath
  }

  /** A commit on a side branch, then back on main: the sha is reachable only from that branch. */
  async function unmergedSha(repo: string): Promise<string> {
    await execGit(repo, ["checkout", "-b", "feat/unmerged"])
    await writeFile(join(repo, "unique.ts"), "export const unique = 1\n")
    await execGit(repo, ["add", "unique.ts"])
    await execGit(repo, ["commit", "-m", "real work"])
    const sha = await headSha(repo)
    await execGit(repo, ["checkout", "main"])
    return sha
  }

  const base = (repo: string, forge: ForgeClient, includeDetached?: boolean) => ({
    repoRoot: repo,
    repoName: "test-repo",
    forge,
    memo: new InMemoryVerdictMemoStore(),
    defaultBranchRef: "main",
    now: FROZEN_NOW,
    ...(includeDetached === undefined ? {} : { includeDetached }),
  })

  it("clean + idle + unmerged commits holds, with or without --include-detached, and apply keeps the commit", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    const sha = await unmergedSha(repo)
    // The only ref left to the commit is the one the worktree's HEAD holds.
    await execGit(repo, ["branch", "-D", "feat/unmerged"])
    const wtPath = await detachedWt(repo, sha)

    for (const includeDetached of [undefined, false, true]) {
      const plan = await planGc(base(repo, new FakeForgeClient(), includeDetached))
      const entry = plan.find((e) => e.path === wtPath)
      expect(entry?.integration?.state).toBe("detached")
      expect(entry?.tree?.state).toBe("clean")
      expect(entry?.class).toBe("hold")
    }

    const plan = await planGc(base(repo, new FakeForgeClient(), true))
    const outcomes = await applyGc(plan, base(repo, new FakeForgeClient(), true))
    expect(outcomes.find((o) => o.path === wtPath)?.result).toBe("held")
    expect((await stat(wtPath)).isDirectory()).toBe(true)
  })

  it("clean + idle + unmerged commits held even when only an open PR's remote branch still references them", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    const sha = await unmergedSha(repo)
    const wtPath = await detachedWt(repo, sha)
    const openForge = new FakeForgeClient([], [pr({ number: 991, headRefOid: sha, state: "open", merged: false, mergedAt: null })])
    const plan = await planGc(base(repo, openForge, true))
    expect(plan.find((e) => e.path === wtPath)?.class).toBe("hold")
  })

  it("clean + idle + an ancestor of base reclaims by default, without --force", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    const sha = await headSha(repo)
    await writeFile(join(repo, "later.txt"), "later\n")
    await execGit(repo, ["add", "later.txt"])
    await execGit(repo, ["commit", "-m", "base moved on"])
    const wtPath = await detachedWt(repo, sha)

    const forge = new FakeForgeClient()
    const plan = await planGc(base(repo, forge))
    expect(plan.find((e) => e.path === wtPath)).toMatchObject({ class: "reclaim" })

    spawnSpy.mockClear()
    const outcomes = await applyGc(plan, base(repo, forge))
    expect(outcomes.find((o) => o.path === wtPath)?.result).toBe("reclaimed")
    expect(forcedRemoveCalls()).toHaveLength(0)
    await expect(stat(wtPath)).rejects.toThrow()
  })

  it("a detached HEAD whose content was squash-merged into base reclaims as squash-merged", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    const sha = await unmergedSha(repo)
    await writeFile(join(repo, "unique.ts"), "export const unique = 1\n")
    await execGit(repo, ["add", "unique.ts"])
    await execGit(repo, ["commit", "-m", "squash of feat/unmerged"])
    const wtPath = await detachedWt(repo, sha)

    const plan = await planGc(base(repo, new FakeForgeClient()))
    expect(plan.find((e) => e.path === wtPath)).toMatchObject({ class: "reclaim", reclaimReason: "squash-merged" })
  })

  it("a detached HEAD that is exactly a merged PR's head reclaims; an unreachable forge proves nothing and holds", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    const sha = await unmergedSha(repo)
    // Base changed the same file differently, so neither squash nor patch tiers can prove it.
    await writeFile(join(repo, "unique.ts"), "export const unique = 2\n")
    await execGit(repo, ["add", "unique.ts"])
    await execGit(repo, ["commit", "-m", "base reworked the file"])
    const wtPath = await detachedWt(repo, sha)

    const mergedForge = new FakeForgeClient([], [pr({ number: 7, headRefOid: sha })])
    const plan = await planGc(base(repo, mergedForge))
    expect(plan.find((e) => e.path === wtPath)?.class).toBe("reclaim")

    const offline = await planGc(base(repo, new UnreachableForgeClient("offline")))
    expect(offline.find((e) => e.path === wtPath)?.class).toBe("hold")
  })

  it("a dirty detached worktree on a base-contained sha is never reclaimed", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    const wtPath = await detachedWt(repo, await headSha(repo))
    await writeFile(join(wtPath, "README.md"), "edited\n")
    const plan = await planGc(base(repo, new FakeForgeClient(), true))
    expect(plan.find((e) => e.path === wtPath)?.class).toBe("hold")
  })
})

// ── ignored files that are not artifacts ─────────────────────────────────
// Git never shows ignored files to `git status`, and a plain `worktree
// remove` tolerates them — so before the `ignoredArtifacts` axis, a
// worktree whose only content was an ignored data/ directory read "clean"
// and was reclaimed with its bytes. Every fixture here drives real git.

describe("gc — gitignored entries that are not artifacts", () => {
  // A forge-confirmed squash merge (same shape as the salvage block's):
  // only `merged` licenses salvage, and only the fake forge's PR record
  // turns the locally-diverged branch into `merged`.
  async function makeMerged(repo: string, branch: string): Promise<void> {
    await execGit(repo, ["checkout", "-b", branch])
    await writeFile(join(repo, "a.txt"), "a\n")
    await execGit(repo, ["add", "a.txt"])
    await execGit(repo, ["commit", "-m", "feat commit"])
    await execGit(repo, ["checkout", "main"])
    await writeFile(join(repo, "unrelated.txt"), "u\n")
    await execGit(repo, ["add", "unrelated.txt"])
    await execGit(repo, ["commit", "-m", "squash commit standing in for the PR merge"])
  }

  async function makeWorktreeWithIgnoredData(repo: string, branch: string, name: string): Promise<string> {
    const wtPath = join(repo, "..", `${name}-${Math.random().toString(36).slice(2)}`)
    cleanupPaths.push(wtPath)
    await addWorktree(repo, wtPath, [], branch)
    await mkdir(join(wtPath, "data"), { recursive: true })
    await writeFile(join(wtPath, "data", "config.json"), "irreplaceable\n")
    // The ignored file's mtime feeds the tree's recency signal too: backdate
    // it like the suite backdates every other fixture write, so the fixtures
    // model the IDLE worktree their assertion is about (the fresh-write case
    // has its own test below).
    const longAgo = new Date(Date.now() - 60 * 60 * 1000)
    await utimes(join(wtPath, "data", "config.json"), longAgo, longAgo)
    // The DIRECTORY mtime counts too (a fresh dir mtime means a file was
    // recently created inside it): backdate it like the file.
    await utimes(join(wtPath, "data"), longAgo, longAgo)
    return wtPath
  }

  it("a merged worktree holding an ignored data/ directory is salvage, never reclaim, and is skipped without --salvage-dirty", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    await writeFile(join(repo, ".gitignore"), "data/\n")
    await execGit(repo, ["add", ".gitignore"])
    await execGit(repo, ["commit", "-m", "gitignore"])
    await makeMerged(repo, "feat/ignored-data")
    const tip = await headSha(repo, "feat/ignored-data")
    const wtPath = await makeWorktreeWithIgnoredData(repo, "feat/ignored-data", "igndata")

    const forge = new FakeForgeClient([pr({ number: 601, headRefOid: tip, headRefName: "feat/ignored-data" })])
    const memo = new InMemoryVerdictMemoStore()
    const plan = await planGc({ repoRoot: repo, repoName: "test-repo", forge, memo, defaultBranchRef: "main", now: FROZEN_NOW })
    const entry = plan.find((e) => e.path === wtPath)
    expect(entry?.tree).toMatchObject({ state: "dirty", preciousIgnored: ["data/"] })
    expect(entry?.class).toBe("salvage")

    const outcomes = await applyGc(plan, {
      repoRoot: repo,
      repoName: "test-repo",
      forge,
      memo,
      defaultBranchRef: "main",
      salvageDirty: false,
      now: FROZEN_NOW,
    })
    const outcome = outcomes.find((o) => o.path === wtPath)
    expect(outcome?.result).toBe("skipped-dirty")
    expect(await readFile(join(wtPath, "data", "config.json"), "utf8")).toBe("irreplaceable\n")
  })

  it("with --salvage-dirty the ignored data/ is archived before the worktree is removed", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    await writeFile(join(repo, ".gitignore"), "data/\n")
    await execGit(repo, ["add", ".gitignore"])
    await execGit(repo, ["commit", "-m", "gitignore"])
    await makeMerged(repo, "feat/ignored-data-2")
    const tip = await headSha(repo, "feat/ignored-data-2")
    const wtPath = await makeWorktreeWithIgnoredData(repo, "feat/ignored-data-2", "igndata2")

    const salvageRoot = await mkdtemp(join(tmpdir(), "wt-gc-ign-salvage-"))
    cleanupPaths.push(salvageRoot)
    const forge = new FakeForgeClient([pr({ number: 602, headRefOid: tip, headRefName: "feat/ignored-data-2" })])
    const memo = new InMemoryVerdictMemoStore()
    const plan = await planGc({ repoRoot: repo, repoName: "test-repo", forge, memo, defaultBranchRef: "main", now: FROZEN_NOW })
    const outcomes = await applyGc(plan, {
      repoRoot: repo,
      repoName: "test-repo",
      forge,
      memo,
      defaultBranchRef: "main",
      salvageDirty: true,
      salvageRoot,
      now: FROZEN_NOW,
    })
    const outcome = outcomes.find((o) => o.path === wtPath) as Extract<GcApplyOutcome, { result: "salvaged" }>
    expect(outcome?.result).toBe("salvaged")
    const manifest = JSON.parse(await readFile(join(outcome.salvageDir, "MANIFEST.json"), "utf8"))
    expect(manifest.ignoredFiles).toEqual(["data/config.json"])
    expect(await readFile(join(outcome.salvageDir, "ignored", "data", "config.json"), "utf8")).toBe("irreplaceable\n")
    const wtList = await execGit(repo, ["worktree", "list", "--porcelain"])
    expect(wtList.stdout).not.toContain(wtPath)
  })

  it("ignored node_modules stays clean under the default patterns but counts as dirt with ignoredArtifacts: []", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    await writeFile(join(repo, ".gitignore"), "node_modules\n")
    await execGit(repo, ["add", ".gitignore"])
    await execGit(repo, ["commit", "-m", "gitignore"])
    await makeMerged(repo, "feat/ignored-nm")
    const tip = await headSha(repo, "feat/ignored-nm")
    const wtPath = join(repo, "..", `ignnm-${Math.random().toString(36).slice(2)}`)
    cleanupPaths.push(wtPath)
    await addWorktree(repo, wtPath, [], "feat/ignored-nm")
    await mkdir(join(wtPath, "node_modules"), { recursive: true })
    await writeFile(join(wtPath, "node_modules", "dep.js"), "module.exports = 1\n")
    // The strict pass (`ignoredArtifacts: []`) walks these for recency —
    // backdate them so the fixture models the idle worktree.
    const nmLongAgo = new Date(Date.now() - 60 * 60 * 1000)
    await utimes(join(wtPath, "node_modules", "dep.js"), nmLongAgo, nmLongAgo)
    await utimes(join(wtPath, "node_modules"), nmLongAgo, nmLongAgo)

    const forge = new FakeForgeClient([pr({ number: 603, headRefOid: tip, headRefName: "feat/ignored-nm" })])
    const memo = new InMemoryVerdictMemoStore()
    const defaults = await planGc({ repoRoot: repo, repoName: "test-repo", forge, memo, defaultBranchRef: "main", now: FROZEN_NOW })
    expect(defaults.find((e) => e.path === wtPath)?.class).toBe("reclaim")

    const strict = await planGc({ repoRoot: repo, repoName: "test-repo", forge, memo, defaultBranchRef: "main", now: FROZEN_NOW, ignoredArtifacts: [] })
    const strictEntry = strict.find((e) => e.path === wtPath)
    expect(strictEntry?.tree).toMatchObject({ state: "dirty", preciousIgnored: ["node_modules/"] })
    expect(strictEntry?.class).toBe("salvage")
  })

  it("an emptied checkout holding an ignored data/ stays salvage — a no-work proof never sees ignored files", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    // The ignore rule lives in `.git/info/exclude`, not a tracked .gitignore:
    // this fixture deletes EVERY tracked file below, which would also delete
    // the tracked rule and un-ignore data/ mid-test.
    await writeFile(join(repo, ".git", "info", "exclude"), "data/\n")
    await makeMerged(repo, "feat/emptied-ignored")
    const tip = await headSha(repo, "feat/emptied-ignored")
    const wtPath = await makeWorktreeWithIgnoredData(repo, "feat/emptied-ignored", "ignempty")
    // Every HEAD file deleted from the working tree — the exact shape
    // `proveDirtCarriesNoWork` explains as `emptied-checkout` when it cannot
    // see the ignored data/ next to it.
    for (const tracked of ["README.md", "a.txt"]) {
      await rm(join(wtPath, tracked), { force: true })
    }

    const forge = new FakeForgeClient([pr({ number: 604, headRefOid: tip, headRefName: "feat/emptied-ignored" })])
    const memo = new InMemoryVerdictMemoStore()
    const plan = await planGc({ repoRoot: repo, repoName: "test-repo", forge, memo, defaultBranchRef: "main", now: FROZEN_NOW })
    const entry = plan.find((e) => e.path === wtPath)
    expect(entry?.class).toBe("salvage")
    expect(entry?.reclaimReason).toBeUndefined()
  })

  it("a fresh worktree holding an ignored data/ directory holds", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    await writeFile(join(repo, ".gitignore"), "data/\n")
    await execGit(repo, ["add", ".gitignore"])
    await execGit(repo, ["commit", "-m", "gitignore"])
    const wtPath = join(repo, "..", `ignfresh-${Math.random().toString(36).slice(2)}`)
    cleanupPaths.push(wtPath)
    await addWorktree(repo, wtPath, ["-b", "wt/fresh-ignored-data"], "main")
    await mkdir(join(wtPath, "data"), { recursive: true })
    await writeFile(join(wtPath, "data", "config.json"), "irreplaceable\n")
    const longAgo = new Date(Date.now() - 60 * 60 * 1000)
    await utimes(join(wtPath, "data", "config.json"), longAgo, longAgo)
    // The DIRECTORY mtime counts too (a fresh dir mtime means a file was
    // recently created inside it): backdate it like the file.
    await utimes(join(wtPath, "data"), longAgo, longAgo)

    const forge = new UnreachableForgeClient("must not be called")
    const memo = new InMemoryVerdictMemoStore()
    const plan = await planGc({ repoRoot: repo, repoName: "test-repo", forge, memo, defaultBranchRef: "main", now: FROZEN_NOW })
    const entry = plan.find((e) => e.path === wtPath)
    expect(entry?.tree).toMatchObject({ state: "dirty" })
    expect(entry?.class).toBe("hold")
  })

  it("a MERGED worktree whose ignored data was just written holds, not salvages", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    await writeFile(join(repo, ".gitignore"), "data/\n")
    await execGit(repo, ["add", ".gitignore"])
    await execGit(repo, ["commit", "-m", "gitignore"])
    await makeMerged(repo, "feat/ignored-fresh-write")
    const tip = await headSha(repo, "feat/ignored-fresh-write")
    const wtPath = join(repo, "..", `ignfresh2-${Math.random().toString(36).slice(2)}`)
    cleanupPaths.push(wtPath)
    await addWorktree(repo, wtPath, [], "feat/ignored-fresh-write")
    await mkdir(join(wtPath, "data"), { recursive: true })
    await writeFile(join(wtPath, "data", "config.json"), "written moments ago\n") // NOT backdated

    const forge = new FakeForgeClient([pr({ number: 605, headRefOid: tip, headRefName: "feat/ignored-fresh-write" })])
    const memo = new InMemoryVerdictMemoStore()
    // No `nowMs` override: the recency comparison runs against the real
    // clock, exactly like a daemon sweep.
    const plan = await planGc({ repoRoot: repo, repoName: "test-repo", forge, memo, defaultBranchRef: "main" })
    const entry = plan.find((e) => e.path === wtPath)
    expect(entry?.class).toBe("hold")

    const outcomes = await applyGc(plan, {
      repoRoot: repo,
      repoName: "test-repo",
      forge,
      memo,
      defaultBranchRef: "main",
      salvageDirty: true,
    })
    const outcome = outcomes.find((o) => o.path === wtPath)
    expect(outcome?.result).toBe("held")
    expect(await readFile(join(wtPath, "data", "config.json"), "utf8")).toBe("written moments ago\n")
  })
})

describe("worktree gc: canary branches", () => {
  it("holds a clean, idle worktree on canary/* and never removes it", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    const wtPath = `${repo}-canary-wt`
    cleanupPaths.push(wtPath)
    await addWorktree(repo, wtPath, ["-b", "canary/main-12-26"], "main")
    const input = { repoRoot: repo, repoName: "test-repo", forge: new FakeForgeClient(), memo: new InMemoryVerdictMemoStore(), defaultBranchRef: "main", now: FROZEN_NOW }

    const plan = await planGc(input)
    expect(plan.find((e) => e.path === wtPath)).toMatchObject({ class: "hold", holdReason: "canary-branch" })

    await applyGc(plan, { ...input, memo: new InMemoryVerdictMemoStore() })
    expect((await listGitWorktrees(repo)).some((w) => w.path === wtPath)).toBe(true)
    expect(await headSha(repo, "canary/main-12-26")).toBe(await headSha(repo, "main"))
  })

  it("apply refuses a stale or transported reclaim entry for a canary/* worktree", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    const wtPath = `${repo}-canary-apply`
    cleanupPaths.push(wtPath)
    await addWorktree(repo, wtPath, ["-b", "canary/base-4b52ce7c27"], "main")
    const head = await headSha(repo, "canary/base-4b52ce7c27")
    const forged = { path: wtPath, branch: "canary/base-4b52ce7c27", head, class: "reclaim", reclaimReason: "merged" } as unknown as Parameters<typeof applyGc>[0][number]
    const out = await applyGc([forged], { repoRoot: repo, repoName: "test-repo", forge: new FakeForgeClient(), memo: new InMemoryVerdictMemoStore(), defaultBranchRef: "main", now: FROZEN_NOW })
    expect(out[0]).toMatchObject({ result: "aborted-reclassified", to: "hold", holdReason: "canary-branch" })
    expect((await listGitWorktrees(repo)).some((w) => w.path === wtPath)).toBe(true)
    expect(await headSha(repo, "canary/base-4b52ce7c27")).toBe(head)
  })

  it("apply refuses a plan entry whose branch is stale but whose worktree is now on canary/*", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    const wtPath = `${repo}-canary-flip`
    cleanupPaths.push(wtPath)
    await addWorktree(repo, wtPath, ["-b", "canary/main-12-26"], "main")
    const head = await headSha(repo, "canary/main-12-26")
    const forged = { path: wtPath, branch: "feat/old", head, class: "reclaim", reclaimReason: "merged" } as unknown as Parameters<typeof applyGc>[0][number]
    const out = await applyGc([forged], { repoRoot: repo, repoName: "test-repo", forge: new FakeForgeClient(), memo: new InMemoryVerdictMemoStore(), defaultBranchRef: "main", now: FROZEN_NOW })
    expect(out[0]).toMatchObject({ result: "aborted-reclassified", holdReason: "canary-branch" })
    expect((await listGitWorktrees(repo)).some((w) => w.path === wtPath)).toBe(true)
  })

  it("a prunable worktree on canary/* is held", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    const wtPath = `${repo}-canary-prunable`
    await addWorktree(repo, wtPath, ["-b", "canary/main-12-27"], "main")
    await rm(wtPath, { recursive: true, force: true })
    const input = { repoRoot: repo, repoName: "test-repo", forge: new FakeForgeClient(), memo: new InMemoryVerdictMemoStore(), defaultBranchRef: "main", now: FROZEN_NOW }
    const plan = await planGc(input)
    expect(plan.find((e) => e.path === wtPath)).toMatchObject({ class: "hold", holdReason: "canary-branch" })
    await applyGc(plan, { ...input, memo: new InMemoryVerdictMemoStore() })
    expect(await headSha(repo, "canary/main-12-27")).toBeTruthy()
  })

  it("apply refuses a forged prunable reclaim entry for a prunable canary worktree", async () => {
    const repo = await makeRepo()
    cleanupPaths.push(repo)
    const wtPath = `${repo}-canary-prunable-forged`
    await addWorktree(repo, wtPath, ["-b", "canary/main-12-28"], "main")
    await rm(wtPath, { recursive: true, force: true })
    const forged = { path: wtPath, branch: "feat/x", head: "0".repeat(40), class: "reclaim", reclaimReason: "prunable", prunable: true } as unknown as Parameters<typeof applyGc>[0][number]
    const out = await applyGc([forged], { repoRoot: repo, repoName: "test-repo", forge: new FakeForgeClient(), memo: new InMemoryVerdictMemoStore(), defaultBranchRef: "main", now: FROZEN_NOW })
    expect(out[0]).toMatchObject({ result: "aborted-reclassified", holdReason: "canary-branch" })
    expect((await listGitWorktrees(repo)).some((w) => w.path === wtPath)).toBe(true)
  })
})
