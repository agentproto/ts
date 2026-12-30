/**
 * Every kept worktree says why, and one locked with `git worktree lock` is
 * held on purpose rather than failing at removal. Real git, fake forge.
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { execGit } from "../exec.js"
import { applyGc, heldBecause, planGc, type GcPlanEntry, type PlanGcInput } from "../gc.js"
import { InMemoryVerdictMemoStore, parseGitWorktreePorcelain } from "../status.js"
import type { BranchVerdictStore } from "../branch-gc.js"
import type { ForgeClient, ForgePullRequestRef } from "../forge.js"

vi.setConfig({ testTimeout: 60_000 })

const cleanup: string[] = []
afterEach(async () => {
  while (cleanup.length) await rm(cleanup.pop()!, { recursive: true, force: true })
})

/** A repo with one worktree on `feat`: one commit, squash-merged on the forge unless `prs` says otherwise. */
async function fixture(prs?: (tip: string) => Partial<ForgePullRequestRef>[]) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "gc-held-because-")))
  cleanup.push(root)
  const repo = join(root, "repo")
  const wt = join(root, "wt")
  await mkdir(repo)
  await execGit(repo, ["init", "-q", "-b", "main"])
  await execGit(repo, ["config", "user.email", "t@example.com"])
  await execGit(repo, ["config", "user.name", "t"])
  await writeFile(join(repo, "a.txt"), "a\n")
  await execGit(repo, ["add", "."])
  await execGit(repo, ["commit", "-q", "-m", "init"])
  await execGit(repo, ["worktree", "add", "-q", "-b", "feat", wt])
  await commit(wt, "feature.txt")
  const tip = (await execGit(wt, ["rev-parse", "HEAD"])).stdout.trim()
  const list = (prs?.(tip) ?? [{ number: 7, state: "closed", merged: true, headRefOid: tip }]) as ForgePullRequestRef[]
  const forge: ForgeClient = {
    pullRequestsForBranch: async () => list,
    pullRequestsForCommit: async () => list,
    ensurePullHeadFetched: async () => {},
  }
  const input: PlanGcInput = {
    repoRoot: repo,
    repoName: "test-repo",
    forge,
    memo: new InMemoryVerdictMemoStore(),
    defaultBranchRef: "main",
    sessionsPath: join(root, "no-sessions.json"),
    liveSessionCwds: [],
    activeMinutes: 0,
  }
  return { repo, wt, input }
}

async function commit(wt: string, file: string): Promise<void> {
  await writeFile(join(wt, file), "x\n")
  await execGit(wt, ["add", "."])
  await execGit(wt, ["commit", "-q", "-m", file])
}

const exists = (p: string) => stat(p).then(() => true, () => false)

describe("a locked worktree", () => {
  it("is held as locked with git's reason, not failed, and kept", async () => {
    const { repo, wt, input } = await fixture()
    await execGit(repo, ["worktree", "lock", "--reason", "serves an installed app", wt])
    const plan = await planGc(input)
    expect(plan).toMatchObject([{ class: "hold", holdReason: "locked", heldBecause: "locked", holdDetail: "serves an installed app" }])
    expect(await applyGc(plan, input)).toMatchObject([
      { result: "held", holdReason: "locked", heldBecause: "locked", holdDetail: "serves an installed app" },
    ])
    expect(await exists(wt)).toBe(true)
  })

  it("locked after the plan: refused before anything is touched", async () => {
    const { repo, wt, input } = await fixture()
    const plan = await planGc(input)
    expect(plan).toMatchObject([{ class: "reclaim" }])
    await execGit(repo, ["worktree", "lock", "--reason", "in use", wt])
    expect(await applyGc(plan, input)).toMatchObject([
      { result: "aborted-reclassified", to: "hold", heldBecause: "locked", holdDetail: "in use" },
    ])
    expect(await exists(wt)).toBe(true)
  })

  it("stays through the reviewed tier even when the lock came after the plan", async () => {
    const { repo, wt, input } = await fixture((tip) => [{ number: 7, state: "closed", merged: false, headRefOid: tip }])
    const plan = await planGc(input)
    expect(plan).toMatchObject([{ class: "hold", heldBecause: "pr-closed-unmerged" }])
    await execGit(repo, ["worktree", "lock", wt])
    const verdicts = { get: async () => ({ gate: { agree: true } }) } as unknown as BranchVerdictStore
    const [outcome] = await applyGc(plan, { ...input, reviewed: { paths: [wt], verdicts } })
    expect(outcome).toMatchObject({ result: "skipped-stale", reason: expect.stringContaining("locked") })
    expect(await exists(wt)).toBe(true)
  })

  it("is read from the porcelain listing, with or without a reason", () => {
    const refs = parseGitWorktreePorcelain(
      "worktree /a\nHEAD 1\nbranch refs/heads/a\nlocked\n\nworktree /b\nHEAD 2\ndetached\nlocked in use\n\nworktree /c\nHEAD 3\ndetached\n",
    )
    expect(refs.map((r) => r.locked)).toEqual(["", "in use", undefined])
  })
})

describe("a locked worktree whose directory is gone", () => {
  it("is held as locked, with its reason", async () => {
    const { repo, wt, input } = await fixture()
    await execGit(repo, ["worktree", "lock", "--reason", "on a portable disk", wt])
    await rm(wt, { recursive: true, force: true })
    expect(await planGc(input)).toMatchObject([{ class: "hold", holdReason: "locked", holdDetail: "on a portable disk" }])
  })
})

describe("a prunable worktree locked after the plan", () => {
  it("is reported as locked, not reclaimed", async () => {
    const { repo, wt, input } = await fixture()
    await rm(wt, { recursive: true, force: true })
    const plan = await planGc(input)
    expect(plan).toMatchObject([{ class: "reclaim", prunable: true }])
    await execGit(repo, ["worktree", "lock", wt])
    expect(await applyGc(plan, input)).toMatchObject([{ result: "aborted-reclassified", to: "hold", heldBecause: "locked" }])
  })
})

describe("heldBecause", () => {
  it("explains real holds end to end, without a holdReason", async () => {
    const open = await fixture((tip) => [{ number: 8, state: "open", merged: false, headRefOid: tip }])
    const openPlan = await planGc(open.input)
    expect(openPlan).toMatchObject([{ class: "hold", heldBecause: "open-pr" }])
    // The reviewed and leftover passes read an absent `holdReason` as "may still be settled".
    expect(openPlan[0]!.holdReason).toBeUndefined()

    const extra = await fixture()
    await commit(extra.wt, "after-the-merge.txt")
    const plan = await planGc(extra.input)
    expect(plan).toMatchObject([{ class: "hold", heldBecause: "commits-beyond-merged-pr" }])
    // Over the daemon's transport the axes are gone: the plan's reason must survive.
    const { tree: _t, integration: _i, liveness: _l, ...transported } = plan[0]!
    expect(await applyGc([transported], extra.input)).toMatchObject([{ result: "held", heldBecause: "commits-beyond-merged-pr" }])
  })

  it("tells ignored data from uncommitted changes on a real tree", async () => {
    const { repo, wt, input } = await fixture((tip) => [{ number: 7, state: "closed", merged: false, headRefOid: tip }])
    await writeFile(join(repo, ".git", "info", "exclude"), "data/\n")
    await mkdir(join(wt, "data"))
    await writeFile(join(wt, "data", "results.json"), "x\n")
    expect(await planGc(input)).toMatchObject([{ class: "hold", heldBecause: "ignored-files" }])
    await writeFile(join(wt, "wip.txt"), "x\n")
    expect(await planGc(input)).toMatchObject([{ class: "hold", heldBecause: "uncommitted-changes" }])
  })

  it("puts the guards first, then a session, then the files, then the commits", () => {
    const idle = { state: "idle", sessions: [], services: [] }
    const dirty = { state: "dirty", modified: 1, staged: 0, untracked: 0, newestMtimeMs: null }
    const why = (e: object) => heldBecause({ tree: { state: "clean" }, liveness: idle, ...e } as unknown as GcPlanEntry)
    expect(why({ holdReason: "recent-activity", tree: dirty })).toBe("recent-activity")
    expect(why({ liveness: { ...idle, state: "sessions" }, tree: dirty })).toBe("live-session")
    expect(why({ tree: dirty, integration: { state: "unpushed" } })).toBe("uncommitted-changes")
    // `untracked` counts the ignored entry, as computeTreeState does.
    expect(why({ tree: { ...dirty, modified: 0, untracked: 1, preciousIgnored: ["data/"] } })).toBe("ignored-files")
    expect(why({ tree: { ...dirty, modified: 0, untracked: 2, preciousIgnored: ["data/"] } })).toBe("uncommitted-changes")
    expect(why({ integration: { state: "local-only" } })).toBe("unmerged-commits")
    expect(why({ integration: { state: "detached" } })).toBe("detached-head")
    expect(why({ integration: { state: "unknown", reason: "offline" } })).toBe("unknown")
  })
})
