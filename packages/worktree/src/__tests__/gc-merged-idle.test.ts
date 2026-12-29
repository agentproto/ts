/**
 * `mergedIdleHours`: a short idle window for a worktree that is finished (its
 * PR merged, its tree clean, no session in it). Everything else keeps waiting
 * for the full `minIdleHours`. Real git, fake forge (same posture as gc.test.ts).
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import { mkdir, mkdtemp, realpath, rm, stat, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { execGit } from "../exec.js"
import { applyGc, planGc, reclaimOneWorktree, type PlanGcInput } from "../gc.js"
import { resolveGcRules } from "../gc-rules.js"
import { InMemoryVerdictMemoStore } from "../status.js"
import type { ForgeClient, ForgePullRequestRef } from "../forge.js"

vi.setConfig({ testTimeout: 60_000 })

const cleanup: string[] = []
afterEach(async () => {
  while (cleanup.length) await rm(cleanup.pop()!, { recursive: true, force: true })
})

const HOUR = 3_600_000

/** A repo with one worktree whose commit and files are `ageHours` old. */
async function fixture(ageHours: number) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "gc-merged-idle-")))
  cleanup.push(root)
  const repo = join(root, "repo")
  const wt = join(root, "wt")
  await mkdir(repo)
  await execGit(repo, ["init", "-q", "-b", "main"])
  await execGit(repo, ["config", "user.email", "t@example.com"])
  await execGit(repo, ["config", "user.name", "t"])
  await writeFile(join(repo, ".gitignore"), "generated/\ndata/\n")
  await writeFile(join(repo, "pnpm-lock.yaml"), "lock: 1\n")
  await writeFile(join(repo, "package.json"), "{}\n")
  await execGit(repo, ["add", "."])
  await commit(repo, "init", 200)
  await execGit(repo, ["worktree", "add", "-q", "-b", "feat", wt])
  await writeFile(join(wt, "feature.txt"), "feature\n")
  await execGit(wt, ["add", "."])
  await commit(wt, "feature", ageHours)
  const mergedTip = (await execGit(wt, ["rev-parse", "HEAD"])).stdout.trim()
  await age(wt, ageHours)
  // Squash-merged on the forge: `main` never contains the tip itself.
  const pr = { number: 7, state: "closed", merged: true, headRefOid: mergedTip } as unknown as ForgePullRequestRef
  const forge: ForgeClient = {
    pullRequestsForBranch: async () => [pr],
    pullRequestsForCommit: async () => [pr],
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
    minIdleHours: 48,
    mergedIdleHours: 2,
  }
  return { repo, wt, input }
}

async function commit(dir: string, message: string, ageHours: number): Promise<void> {
  const date = new Date(Date.now() - ageHours * HOUR).toISOString()
  process.env.GIT_COMMITTER_DATE = date
  try {
    await execGit(dir, ["commit", "-q", "-m", message, "--date", date])
  } finally {
    delete process.env.GIT_COMMITTER_DATE
  }
}

/** Age every listed file, and by default all the tracked ones. */
async function age(wt: string, ageHours: number, files?: string[]): Promise<void> {
  const old = new Date(Date.now() - ageHours * HOUR)
  const list = files ?? (await execGit(wt, ["ls-files", "-z"])).stdout.split("\0").filter(Boolean)
  for (const f of list) await utimes(join(wt, f), old, old)
}

async function put(wt: string, file: string, text: string, ageHours: number): Promise<void> {
  await mkdir(dirname(join(wt, file)), { recursive: true })
  await writeFile(join(wt, file), text)
  await age(wt, ageHours, [file])
}

const exists = (p: string) => stat(p).then(() => true, () => false)

describe("mergedIdleHours", () => {
  it("reclaims a squash-merged, clean worktree after the short window", async () => {
    const { wt, input } = await fixture(3)
    const plan = await planGc(input)
    expect(plan).toMatchObject([{ class: "reclaim", integration: { state: "merged" } }])
    expect(await applyGc(plan, input)).toMatchObject([{ result: "reclaimed" }])
    expect(await exists(wt)).toBe(false)
  })

  it("applies to the exit-time reclaim of a single worktree too", async () => {
    const { wt, input } = await fixture(3)
    expect(await reclaimOneWorktree(wt, input)).toMatchObject({ result: "reclaimed" })
  })

  it("holds it inside the short window, and for all of minIdleHours when the rule is not set", async () => {
    const recent = await fixture(1)
    expect(await planGc(recent.input)).toMatchObject([{ class: "hold", holdReason: "recent-activity" }])
    const { input } = await fixture(3)
    expect(await planGc({ ...input, mergedIdleHours: undefined })).toMatchObject([
      { class: "hold", holdReason: "recent-activity" },
    ])
  })

  it("never lengthens the wait", async () => {
    const { input } = await fixture(3)
    expect(await planGc({ ...input, minIdleHours: 2, mergedIdleHours: 48 })).toMatchObject([{ class: "reclaim" }])
  })

  it("reclaims when only installed dependencies changed", async () => {
    const { wt, input } = await fixture(3)
    await put(wt, "pnpm-lock.yaml", "lock: 2\n", 3)
    const plan = await planGc(input)
    expect(plan).toMatchObject([{ class: "reclaim" }])
    expect(await applyGc(plan, input)).toMatchObject([{ result: "reclaimed" }])
  })

  it("reclaims over a declared generated file, keeps an undeclared ignored one", async () => {
    const { wt, input } = await fixture(3)
    await put(wt, "generated/a.ts", "x\n", 3)
    const declared = { ...input, ignoredArtifacts: resolveGcRules([{ ignoredArtifacts: ["generated"] }]).ignoredArtifacts }
    expect(await planGc(declared)).toMatchObject([{ class: "reclaim" }])
    await put(wt, "data/results.json", "x\n", 3)
    const plan = await planGc(declared)
    expect(plan).toMatchObject([{ class: "hold", holdReason: "recent-activity" }])
    await applyGc(plan, { ...declared, salvageDirty: true })
    expect(await exists(join(wt, "data/results.json"))).toBe(true)
  })

  it("always keeps unpushed work, however old", async () => {
    const extra = await fixture(300)
    await put(extra.wt, "more.txt", "unpushed\n", 200)
    await execGit(extra.wt, ["add", "."])
    await commit(extra.wt, "after the merge", 200)
    const plan = await planGc(extra.input)
    expect(plan[0]!.class).toBe("hold")
    await applyGc(plan, extra.input)
    expect(await exists(join(extra.wt, "more.txt"))).toBe(true)

    const edited = await fixture(3)
    await put(edited.wt, "feature.txt", "edited\n", 3)
    const editedPlan = await planGc(edited.input)
    expect(editedPlan[0]!.class).toBe("hold")
    await applyGc(editedPlan, edited.input)
    expect(await exists(edited.wt)).toBe(true)
  })

  it("keeps a worktree with a live session, and waits in full when the daemon was not asked", async () => {
    const { wt, input } = await fixture(3)
    expect(await planGc({ ...input, liveSessionCwds: [wt], protectedPaths: [wt] })).toMatchObject([
      { class: "hold", holdReason: "live-session-cwd" },
    ])
    expect(await planGc({ ...input, liveSessionCwds: undefined })).toMatchObject([
      { class: "hold", holdReason: "recent-activity" },
    ])
  })

  it("re-checks the short window at apply time", async () => {
    const { wt, input } = await fixture(3)
    const plan = await planGc(input)
    await age(wt, 0, ["feature.txt"])
    expect(await applyGc(plan, input)).toMatchObject([{ result: "aborted-reclassified", holdReason: "recent-activity" }])
    expect(await exists(wt)).toBe(true)
  })
})

describe("mergedIdleHours across gc rule layers", () => {
  it("is kept with the layer that set it; a layer that only sets minIdleHours takes the decision back", () => {
    expect(resolveGcRules([{ minIdleHours: 48, mergedIdleHours: 2 }])).toMatchObject({ minIdleHours: 48, mergedIdleHours: 2 })
    expect(resolveGcRules([{ minIdleHours: 48 }, { mergedIdleHours: 2 }])).toMatchObject({ minIdleHours: 48, mergedIdleHours: 2 })
    expect(resolveGcRules([{ mergedIdleHours: 2 }, { minIdleHours: 48 }]).mergedIdleHours).toBeUndefined()
    expect(resolveGcRules([{ minIdleHours: 48, mergedIdleHours: 2 }, { activeMinutes: 30 }]).mergedIdleHours).toBeUndefined()
  })
})
