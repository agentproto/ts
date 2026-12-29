/**
 * Machine-local files (`.env*`, `*.local.json`) a repo declares as ignored
 * artifacts: gc may still remove the worktree, but only once every version the
 * main checkout does not already hold is backed up. Real git, fake forge.
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { execGit } from "../exec.js"
import { applyGc, planGc, type PlanGcInput } from "../gc.js"
import { InMemoryVerdictMemoStore } from "../status.js"
import type { ForgeClient, ForgePullRequestRef } from "../forge.js"

vi.setConfig({ testTimeout: 60_000 })

const cleanup: string[] = []
afterEach(async () => {
  while (cleanup.length) await rm(cleanup.pop()!, { recursive: true, force: true })
})

const put = async (path: string, content: string) => {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, content)
}
const exists = (path: string) => stat(path).then(() => true, () => false)

/** A repo with `names.length` merged, clean, idle worktrees. */
async function fixture(names: string[] = ["a"]) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "gc-local-files-")))
  cleanup.push(root)
  const repo = join(root, "repo")
  await mkdir(repo)
  await execGit(repo, ["init", "-q", "-b", "main"])
  await execGit(repo, ["config", "user.email", "t@example.com"])
  await execGit(repo, ["config", "user.name", "t"])
  await put(join(repo, ".gitignore"), ".env.local\nsettings.local.json\nnested/\nnode_modules/\nother/\n")
  await put(join(repo, "app/.env.defaults"), "TRACKED=1\n")
  await execGit(repo, ["add", "."])
  await execGit(repo, ["commit", "-qm", "init"])
  await put(join(repo, "envs/.env.local"), "KEY=main\n")
  const worktrees: string[] = []
  const tips = new Map<string, string>()
  for (const name of names) {
    const wt = join(root, "wts", name)
    await execGit(repo, ["worktree", "add", "-q", "-b", name, wt])
    await put(join(wt, `${name}.txt`), name)
    await execGit(wt, ["add", "."])
    await execGit(wt, ["commit", "-qm", name])
    tips.set(name, (await execGit(wt, ["rev-parse", "HEAD"])).stdout.trim())
    worktrees.push(wt)
  }
  const pr = (branch: string) =>
    ({ number: 7, state: "closed", merged: true, headRefOid: tips.get(branch) }) as unknown as ForgePullRequestRef
  const forge: ForgeClient = {
    pullRequestsForBranch: async (branch: string) => (tips.has(branch) ? [pr(branch)] : []),
    pullRequestsForCommit: async () => [],
    ensurePullHeadFetched: async () => {},
  } as unknown as ForgeClient
  const input: PlanGcInput = {
    repoRoot: repo,
    repoName: "test-repo",
    forge,
    memo: new InMemoryVerdictMemoStore(),
    defaultBranchRef: "main",
    sessionsPath: join(root, "no-sessions.json"),
    liveSessionCwds: [],
    activeMinutes: 0,
    ignoredArtifacts: ["**/.env.local", "**/settings.local.json", "nested", "node_modules"],
  }
  const salvageRoot = join(root, "salvage")
  const run = async (extra: { salvageDirty?: boolean; salvageRoot?: string; worktreesRoot?: string } = {}) =>
    applyGc(await planGc({ ...input, ...extra }), { ...input, salvageRoot, ...extra })
  const store = join(salvageRoot, "test-repo", "local-files")
  const backups = async () => ((await exists(store)) ? (await readdir(store)).filter((f) => f !== "index.jsonl") : [])
  return { root, repo, worktrees, wt: worktrees[0]!, run, store, backups, salvageRoot }
}

describe("gc backs up machine-local files before removing a worktree", () => {
  it("removes without a backup when the main checkout holds the same bytes", async () => {
    const f = await fixture()
    await put(join(f.wt, "envs/.env.local"), "KEY=main\n")
    expect((await f.run())[0]).toMatchObject({ result: "reclaimed" })
    expect(await f.backups()).toEqual([])
  })

  it("backs up a version the main checkout does not hold, privately, then removes", async () => {
    const f = await fixture()
    await put(join(f.wt, "envs/.env.local"), "KEY=only-here\n")
    const [outcome] = await f.run()
    expect(outcome).toMatchObject({ result: "reclaimed", localFilesBackedUp: ["envs/.env.local"] })
    expect(await exists(f.wt)).toBe(false)
    const [file] = await f.backups()
    expect(await readFile(join(f.store, file!), "utf8")).toBe("KEY=only-here\n")
    expect((await stat(join(f.store, file!))).mode & 0o777).toBe(0o600)
    expect((await stat(f.store)).mode & 0o777).toBe(0o700)
    const index = await readFile(join(f.store, "index.jsonl"), "utf8")
    expect(JSON.parse(index.trim())).toMatchObject({ worktree: f.wt, branch: "a", path: "envs/.env.local", file })
    expect(index).not.toContain("only-here")
  })

  it("keeps one copy of a version shared by several worktrees, and one index line for each", async () => {
    const f = await fixture(["a", "b"])
    for (const wt of f.worktrees) await put(join(wt, "envs/.env.local"), "KEY=shared\n")
    expect((await f.run()).map((o) => o.result)).toEqual(["reclaimed", "reclaimed"])
    expect(await f.backups()).toHaveLength(1)
    expect((await readFile(join(f.store, "index.jsonl"), "utf8")).trim().split("\n")).toHaveLength(2)
  })

  it("covers *.local.json and files below a declared directory, not node_modules, tracked files or links", async () => {
    const f = await fixture()
    await put(join(f.wt, ".claude/settings.local.json"), "{}")
    await put(join(f.wt, "nested/repo/.env"), "N=1\n")
    await put(join(f.wt, "node_modules/pkg/.env"), "P=1\n")
    await symlink(join(f.repo, "envs/.env.local"), join(f.wt, "app/.env.local"))
    const [outcome] = await f.run()
    expect(outcome).toMatchObject({
      result: "reclaimed",
      localFilesBackedUp: [".claude/settings.local.json", "nested/repo/.env"],
    })
  })

  it("keeps the worktree when the backup cannot be written", async () => {
    const f = await fixture()
    await put(join(f.wt, "envs/.env.local"), "KEY=only-here\n")
    await writeFile(join(f.root, "not-a-dir"), "")
    const [outcome] = await f.run({ salvageRoot: join(f.root, "not-a-dir") })
    expect(outcome).toMatchObject({ result: "failed", message: expect.stringContaining("nothing removed") })
    expect(await readFile(join(f.wt, "envs/.env.local"), "utf8")).toBe("KEY=only-here\n")
  })

  it("backs up on the salvage path too, where the archive holds only undeclared files", async () => {
    const f = await fixture()
    await put(join(f.wt, "envs/.env.local"), "KEY=only-here\n")
    await put(join(f.wt, "other/data.txt"), "data")
    const old = new Date(Date.now() - 100 * 3_600_000)
    for (const path of ["other/data.txt", "other"]) await utimes(join(f.wt, path), old, old)
    const [outcome] = await f.run({ salvageDirty: true })
    expect(outcome).toMatchObject({ result: "salvaged", localFilesBackedUp: ["envs/.env.local"] })
  })

  it("backs up from an orphan directory git no longer knows", async () => {
    const f = await fixture()
    await put(join(f.wt, "envs/.env.local"), "KEY=only-here\n")
    await rm(join(f.repo, ".git/worktrees/a"), { recursive: true })
    const old = new Date(Date.now() - 100 * 3_600_000)
    await utimes(f.wt, old, old)
    const [outcome] = await f.run({ worktreesRoot: join(f.root, "wts") })
    expect(outcome).toMatchObject({ result: "reclaimed", reclaimReason: "orphan" })
    expect(outcome).toHaveProperty("localFilesBackedUp", expect.arrayContaining(["envs/.env.local"]))
    expect(await exists(f.wt)).toBe(false)
  })
})
