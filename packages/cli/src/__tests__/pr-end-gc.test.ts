/**
 * `worktrees.gcOnPrEnd` end to end: the subscriber over the REAL daemon gc
 * port (`makeWorktreeGcRunner`), on throwaway repos with a bare `origin`. Only
 * the forge is faked. Each case checks one thing that must never be lost.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest"
import { mkdir, mkdtemp, open, rm, utimes, writeFile } from "node:fs/promises"
import { existsSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"
import type { ForgePullRequestRef } from "@agentproto/worktree"

const forgePrs = vi.hoisted(() => ({ current: [] as unknown[] }))

// The CLI command asks a running daemon for its sessions: never the real one.
vi.mock("../commands/_daemon-helpers.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../commands/_daemon-helpers.js")>()),
  discoverDaemon: async () => ({ found: null }),
}))

vi.mock("@agentproto/worktree", async importOriginal => {
  const real = await importOriginal<typeof import("@agentproto/worktree")>()
  return {
    ...real,
    createForgeClient: async () => ({
      pullRequestsForBranch: async (branch: string) =>
        (forgePrs.current as ForgePullRequestRef[]).filter(p => p.headRefName === branch),
      pullRequestsForCommit: async () => [],
      ensurePullHeadFetched: async () => {},
    }),
  }
})

import { createPrEndGc, hasOpenFilesUnder, linkedWorktreesOnBranch } from "@agentproto/runtime"
import { makeWorktreeAutoReclaimer, makeWorktreeGcRunner, runWorktree } from "../commands/worktree.js"

vi.setConfig({ testTimeout: 60_000 })

const cleanupPaths: string[] = []
const savedEnv: Record<string, string | undefined> = {}

beforeEach(async () => {
  // Isolate every ~/.agentproto read (gc rules, sessions, verdict memo).
  const home = realpathSync(await mkdtemp(join(tmpdir(), "pr-end-gc-home-")))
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

const HOUR = 3_600_000
/** Older than the 2 h idle floor. */
const OLD = new Date(Date.now() - 5 * HOUR)

function git(cwd: string, ...args: string[]): string {
  const res = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_DATE: OLD.toISOString(), GIT_COMMITTER_DATE: OLD.toISOString() },
  })
  if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`)
  return res.stdout.trim()
}

async function put(dir: string, file: string, text: string): Promise<void> {
  await writeFile(join(dir, file), text)
  await utimes(join(dir, file), OLD, OLD)
}

/**
 * A repo whose `feat` branch was squash-merged into `origin/main` and then
 * deleted on the remote, with its worktree still here; `other` is a second,
 * just as reclaimable worktree that no PR event names.
 */
async function fixture() {
  const root = realpathSync(await mkdtemp(join(tmpdir(), "pr-end-gc-repo-")))
  cleanupPaths.push(root)
  const origin = join(root, "origin.git")
  const repo = join(root, "repo")
  const wt = join(root, "wt-feat")
  const other = join(root, "wt-other")
  await mkdir(origin)
  git(origin, "init", "-q", "--bare", "-b", "main")
  git(root, "clone", "-q", origin, repo)
  git(repo, "config", "user.email", "t@example.com")
  git(repo, "config", "user.name", "t")
  git(repo, "checkout", "-q", "-b", "main")
  await put(repo, "README.md", "hi\n")
  git(repo, "add", ".")
  git(repo, "commit", "-q", "-m", "init")
  git(repo, "push", "-q", "-u", "origin", "main")
  git(repo, "remote", "set-head", "origin", "main")
  git(repo, "worktree", "add", "-q", "-b", "other", other)
  git(repo, "worktree", "add", "-q", "-b", "feat", wt)
  await put(wt, "feature.txt", "feature\n")
  git(wt, "add", ".")
  git(wt, "commit", "-q", "-m", "feature")
  git(wt, "push", "-q", "-u", "origin", "feat")
  const mergedHead = git(wt, "rev-parse", "HEAD")
  git(repo, "merge", "-q", "--squash", "feat")
  git(repo, "commit", "-q", "-m", "feature (#7)")
  git(repo, "push", "-q", "origin", "main")
  git(repo, "push", "-q", "origin", "--delete", "feat")
  forgePrs.current = [
    { number: 7, state: "closed", merged: true, mergedAt: OLD.toISOString(), headRefName: "feat", headRefOid: mergedHead },
  ]
  // A checkout just written counts as activity: age both copies' files.
  for (const dir of [wt, other]) {
    for (const file of git(dir, "ls-files").split("\n")) await utimes(join(dir, file), OLD, OLD)
    await utimes(git(dir, "rev-parse", "--path-format=absolute", "--git-path", "index"), OLD, OLD)
  }
  return { repo, wt, other }
}

/** Deliver the close event and wait for the run it triggers. */
async function closePr(repo: string, sessionCwds: string[] = [], state = "MERGED"): Promise<string[]> {
  const log: string[] = []
  const gc = createPrEndGc({
    enabled: async () => true,
    viewPr: async () => ({ state, headRefName: "feat", baseRefName: "main", isCrossRepository: false }),
    reposFor: async () => [repo],
    worktreesOnBranch: linkedWorktreesOnBranch,
    runGc: makeWorktreeGcRunner(),
    liveSessionCwds: () => sessionCwds,
    hasOpenFiles: hasOpenFilesUnder,
    log: line => log.push(line),
  })
  gc.onEvent({ type: "github.pull_request.closed", data: { repo: "acme/widgets", number: 7 } })
  await gc.idle()
  gc.stop()
  return log
}

describe("worktree removal when a PR ends", () => {
  it("removes a squash-merged copy whose remote branch is gone, and no other copy", async () => {
    const { repo, wt, other } = await fixture()
    const log = await closePr(repo)
    expect(log).toEqual([`[pr-end-gc] acme/widgets#7: reclaimed ${wt}`])
    expect(existsSync(wt)).toBe(false)
    expect(existsSync(other)).toBe(true)
    expect(git(repo, "branch", "--list", "other")).toContain("other")
  })

  it("keeps a dirty copy", async () => {
    const { repo, wt } = await fixture()
    await put(wt, "notes.txt", "not committed\n")
    expect(await closePr(repo)).toEqual([`[pr-end-gc] acme/widgets#7: skipped-dirty ${wt}`])
    expect(existsSync(join(wt, "notes.txt"))).toBe(true)
  })

  it("keeps a copy with a live session in it", async () => {
    const { repo, wt } = await fixture()
    expect(await closePr(repo, [wt])).toEqual([`[pr-end-gc] acme/widgets#7: held ${wt} (live-session-cwd)`])
    expect(existsSync(wt)).toBe(true)
  })

  it("keeps a commit made after the merge", async () => {
    const { repo, wt } = await fixture()
    await put(wt, "later.txt", "after the merge\n")
    git(wt, "add", ".")
    git(wt, "commit", "-q", "-m", "follow-up")
    expect(await closePr(repo)).toEqual([`[pr-end-gc] acme/widgets#7: held ${wt} (commits-beyond-merged-pr)`])
    expect(existsSync(join(wt, "later.txt"))).toBe(true)
  })

  it("keeps a branch closed without merge whose work is not in base", async () => {
    const { repo, wt } = await fixture()
    await put(wt, "abandoned.txt", "never merged\n")
    git(wt, "add", ".")
    git(wt, "commit", "-q", "-m", "abandoned")
    forgePrs.current = [
      { number: 7, state: "closed", merged: false, mergedAt: null, headRefName: "feat", headRefOid: git(wt, "rev-parse", "HEAD") },
    ]
    expect(await closePr(repo, [], "CLOSED")).toEqual([`[pr-end-gc] acme/widgets#7: held ${wt} (pr-closed-unmerged)`])
    expect(existsSync(wt)).toBe(true)
  })

  it("keeps a copy a process holds a file open in", async () => {
    const { repo, wt } = await fixture()
    const handle = await open(join(wt, "feature.txt"), "r")
    try {
      const log = await closePr(repo)
      expect(log.join("\n")).toMatch(/file open/)
      expect(existsSync(wt)).toBe(true)
    } finally {
      await handle.close()
    }
  })

  it("keeps a copy written in the last two hours", async () => {
    const { repo, wt } = await fixture()
    await utimes(join(wt, "feature.txt"), new Date(), new Date())
    expect(await closePr(repo)).toEqual([`[pr-end-gc] acme/widgets#7: held ${wt} (recent-activity)`])
    expect(existsSync(wt)).toBe(true)
  })
})

/** The three daemon and CLI paths that remove worktrees, and their `apps.json` guard. */
describe.each([
  [
    "the daemon sweep",
    async (repo: string) => {
      await makeWorktreeGcRunner()({ repoRoot: repo, apply: true, salvageDirty: false, includeDetached: false })
    },
  ],
  [
    "the `worktree gc` command",
    async (repo: string) => {
      const code = await runWorktree(["gc", "--repo", repo, "--apply"])
      if (code !== 0) throw new Error(vi.mocked(process.stderr.write).mock.calls.map(c => String(c[0])).join(""))
    },
  ],
  [
    "the session-exit reclaim",
    async (_repo: string, wt: string) => {
      await makeWorktreeAutoReclaimer()(wt)
    },
  ],
] as [string, (repo: string, wt: string) => Promise<void>][])("installed apps: %s", (_name, sweep) => {
  beforeEach(() => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true)
    vi.spyOn(process.stdout, "write").mockImplementation(() => true)
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  async function appsJson(text: string): Promise<void> {
    const home = join(process.env["HOME"]!, ".agentproto")
    await mkdir(home, { recursive: true })
    await writeFile(join(home, "apps.json"), text)
  }

  it("removes the copy when there is no apps.json", async () => {
    const { repo, wt } = await fixture()
    await sweep(repo, wt)
    expect(existsSync(wt)).toBe(false)
  })

  it("keeps the copy an app is installed from", async () => {
    const { repo, wt } = await fixture()
    await appsJson(JSON.stringify({ apps: [{ appId: "@acme/live", dir: wt }] }))
    await sweep(repo, wt)
    expect(existsSync(wt)).toBe(true)
  })

  it.each(["{ truncated", '{"apps":{}}', '{"apps":[{"appId":"@acme/live"}]}'])(
    "removes nothing and says why when apps.json reads %s",
    async text => {
      const { repo, wt, other } = await fixture()
      await appsJson(text)
      await expect(sweep(repo, wt)).rejects.toThrow(/cannot read the installed apps/)
      expect(existsSync(wt)).toBe(true)
      expect(existsSync(other)).toBe(true)
    },
  )
})
