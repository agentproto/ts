/**
 * Nested git repositories inside a worktree (a monorepo's ignored nested
 * clones) are sometimes covered by an `ignoredArtifacts` path glob. gc must
 * still protect work that lives inside them — local commits, human edits,
 * ignored data — while not treating the provisioning-generated turbo.json
 * cache-off overrides as dirt. Real git fixtures throughout.
 */
import { describe, it, expect, afterEach, vi } from "vitest"
import { mkdir, mkdtemp, realpath, rm, stat, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { execGit } from "../exec.js"
import { applyGc, planGc, type PlanGcInput } from "../gc.js"
import { listPreciousIgnoredEntries } from "../ignored-artifacts.js"
import { InMemoryVerdictMemoStore } from "../status.js"
import type { ForgeClient, ForgePullRequestRef } from "../forge.js"

vi.setConfig({ testTimeout: 60_000 })

const cleanup: string[] = []
afterEach(async () => {
  while (cleanup.length) await rm(cleanup.pop()!, { recursive: true, force: true })
})

const OUTER_PATTERNS = ["nested/*"]
const GENERATED_TURBO = '{\n  "extends": ["//"],\n  "tasks": {"build":{"cache":false},"check-types":{"cache":false}}\n}\n'
const COMMITTED_TURBO = '{\n  "extends": ["//"],\n  "tasks": {"build": {"dependsOn": ["gen"]}}\n}\n'
const MERGED_TURBO = '{\n  "extends": ["//"],\n  "tasks": {\n    "build": {"dependsOn": ["gen"], "cache": false}\n  }\n}\n'

async function commit(dir: string, message: string, ageHours = 200): Promise<void> {
  const date = new Date(Date.now() - ageHours * 3_600_000).toISOString()
  process.env.GIT_COMMITTER_DATE = date
  try {
    await execGit(dir, ["commit", "-q", "-m", message, "--date", date])
  } finally {
    delete process.env.GIT_COMMITTER_DATE
  }
}

async function ageTree(dir: string, ageHours = 200): Promise<void> {
  const old = new Date(Date.now() - ageHours * 3_600_000)
  const listed = (await execGit(dir, ["ls-files", "-z"])).stdout.split("\0").filter(Boolean)
  for (const f of listed) await utimes(join(dir, f), old, old)
}

/** Outer repo with a merged worktree `wt` plus a pushed nested clone at
 *  `wt/nested/ts` carrying the provisioning-generated turbo.json edits. */
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "gc-nested-")))
  cleanup.push(root)
  const repo = join(root, "repo")
  const wt = join(root, "wt")
  const remote = join(root, "remote.git")
  await mkdir(repo)
  await execGit(repo, ["init", "-q", "-b", "main"])
  await execGit(repo, ["config", "user.email", "t@example.com"])
  await execGit(repo, ["config", "user.name", "t"])
  await writeFile(join(repo, ".gitignore"), "nested/*\n")
  await writeFile(join(repo, "README.md"), "hello\n")
  await execGit(repo, ["add", "."])
  await commit(repo, "init")
  await execGit(repo, ["worktree", "add", "-q", "-b", "feat", wt])
  await writeFile(join(wt, "feature.txt"), "feature\n")
  await execGit(wt, ["add", "feature.txt"])
  await commit(wt, "feature", 3)
  const tip = (await execGit(wt, ["rev-parse", "HEAD"])).stdout.trim()
  await ageTree(wt, 3)

  const nested = join(wt, "nested", "ts")
  await mkdir(nested, { recursive: true })
  await execGit(nested, ["init", "-q", "-b", "main"])
  await execGit(nested, ["config", "user.email", "t@example.com"])
  await execGit(nested, ["config", "user.name", "t"])
  await writeFile(join(nested, ".gitignore"), "node_modules/\n")
  await mkdir(join(nested, "packages", "apps"), { recursive: true })
  await mkdir(join(nested, "packages", "core"), { recursive: true })
  await writeFile(join(nested, "packages", "apps", "turbo.json"), COMMITTED_TURBO)
  await writeFile(join(nested, "packages", "core", "package.json"), '{"scripts":{"build":"x"}}\n')
  await writeFile(join(nested, "notes.txt"), "notes\n")
  await execGit(nested, ["add", "."])
  await commit(nested, "init", 3)
  await execGit(root, ["init", "-q", "--bare", remote])
  await execGit(nested, ["remote", "add", "origin", remote])
  await execGit(nested, ["push", "-q", "-u", "origin", "main"])

  // What provisioning leaves behind: the tracked package turbo.json merged
  // with cache:false, and generated ignored turbo.json overrides added to
  // every other package.
  await writeFile(join(nested, "packages", "apps", "turbo.json"), MERGED_TURBO)
  await writeFile(join(nested, "packages", "core", "turbo.json"), GENERATED_TURBO)
  await writeFile(join(nested, ".git", "info", "exclude"), "**/turbo.json\n")

  const pr = { number: 7, state: "closed", merged: true, headRefOid: tip } as unknown as ForgePullRequestRef
  const forge: ForgeClient = {
    pullRequestsForBranch: async () => [pr],
    pullRequestsForCommit: async () => [pr],
    ensurePullHeadFetched: async () => {},
  }
  const input: PlanGcInput = {
    repoRoot: repo,
    repoName: "outer",
    forge,
    memo: new InMemoryVerdictMemoStore(),
    defaultBranchRef: "main",
    sessionsPath: join(root, "no-sessions.json"),
    ignoredArtifacts: OUTER_PATTERNS,
    activeMinutes: 0,
  }
  return { root, repo, wt, nested, input }
}

const exists = (p: string) => stat(p).then(() => true, () => false)

describe("worktree_gc: nested repositories inside an ignored artifact path", () => {
  it("treats a clean, pushed nested clone with only generated turbo.json edits as an artifact", async () => {
    const { wt, input } = await fixture()
    expect(await listPreciousIgnoredEntries(input.repoRoot, wt, OUTER_PATTERNS)).toEqual([])
    const plan = await planGc(input)
    expect(plan).toMatchObject([{ class: "reclaim" }])
    expect(await applyGc(plan, input)).toMatchObject([{ result: "reclaimed" }])
    expect(await exists(wt)).toBe(false)
  })

  it("keeps a copy whose nested repo has an unpushed commit", async () => {
    const { wt, nested, input } = await fixture()
    await writeFile(join(nested, "unpushed.txt"), "work that never left\n")
    await execGit(nested, ["add", "unpushed.txt"])
    await commit(nested, "unpushed work", 2)
    expect(await listPreciousIgnoredEntries(input.repoRoot, wt, OUTER_PATTERNS)).toEqual(["nested/ts/"])
    const plan = await planGc(input)
    expect(plan[0]!.class).not.toBe("reclaim")
    expect(await applyGc(plan, input)).not.toMatchObject([{ result: "reclaimed" }])
    expect(await exists(wt)).toBe(true)
  })

  it("keeps a copy whose nested repo holds a human-modified file", async () => {
    const { wt, nested, input } = await fixture()
    await writeFile(join(nested, "notes.txt"), "edited by a person\n")
    expect(await listPreciousIgnoredEntries(input.repoRoot, wt, OUTER_PATTERNS)).toEqual(["nested/ts/"])
    const plan = await planGc(input)
    expect(plan[0]!.class).not.toBe("reclaim")
    expect(await applyGc(plan, input)).not.toMatchObject([{ result: "reclaimed" }])
    expect(await exists(wt)).toBe(true)
  })

  it("keeps a copy whose nested repo has an unpushed commit on another local branch", async () => {
    const { wt, nested, input } = await fixture()
    await execGit(nested, ["checkout", "-q", "-b", "local-only"])
    await writeFile(join(nested, "branch-only.txt"), "only on a local branch\n")
    await execGit(nested, ["add", "branch-only.txt"])
    await commit(nested, "work on another local branch", 2)
    await execGit(nested, ["checkout", "-q", "main"])
    expect(await listPreciousIgnoredEntries(input.repoRoot, wt, OUTER_PATTERNS)).toEqual(["nested/ts/"])
    const plan = await planGc(input)
    expect(plan[0]!.class).not.toBe("reclaim")
    expect(await applyGc(plan, input)).not.toMatchObject([{ result: "reclaimed" }])
    expect(await exists(wt)).toBe(true)
  })

  it("keeps a copy whose nested repo registers another worktree", async () => {
    const { wt, nested, input, root } = await fixture()
    await execGit(nested, ["worktree", "add", "-q", join(root, "nested-extra"), "-b", "extra"])
    expect(await listPreciousIgnoredEntries(input.repoRoot, wt, OUTER_PATTERNS)).toEqual(["nested/ts/"])
    const plan = await planGc(input)
    expect(plan[0]!.class).not.toBe("reclaim")
    expect(await applyGc(plan, input)).not.toMatchObject([{ result: "reclaimed" }])
    expect(await exists(wt)).toBe(true)
  })

  it("keeps a copy that has a live session even when its nested clone is clean", async () => {
    const { wt, input } = await fixture()
    const live = { ...input, protectedPaths: [wt] }
    const plan = await planGc(live)
    expect(plan).toMatchObject([{ class: "hold", holdReason: "live-session-cwd" }])
    expect(await applyGc(plan, { ...live, salvageDirty: true })).toMatchObject([{ result: "held" }])
    expect(await exists(wt)).toBe(true)
  })
})
