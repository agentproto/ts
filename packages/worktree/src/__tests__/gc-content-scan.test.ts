/**
 * The idle-window scan stats every file of every worktree. It must not do so
 * on the caller's event loop (the daemon runs gc in-process), and whatever it
 * could not read must keep the worktree: an old commit alone never proves a
 * worktree idle.
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import { chmod, mkdir, mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const statCalls = vi.hoisted(() => ({ paths: [] as string[] }))
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  const lstat = ((...args: Parameters<typeof actual.lstat>) => {
    statCalls.paths.push(String(args[0]))
    return actual.lstat(...args)
  }) as typeof actual.lstat
  return { ...actual, lstat, default: { ...actual, lstat } }
})

import { newestMtimeOf } from "../content-scan.js"
import { execArgv, execGit, withExecDeadline } from "../exec.js"
import { planGc, worktreeContentActivityMs } from "../gc.js"
import { InMemoryVerdictMemoStore } from "../status.js"
import type { ForgeClient } from "../forge.js"

const OLD = new Date("2020-01-01T00:00:00Z")
const FILES = 150
const names = Array.from({ length: FILES }, (_, i) => `src/file-${i}.ts`)
const isRoot = process.getuid?.() === 0

const cleanup: string[] = []
afterEach(async () => {
  statCalls.paths = []
  while (cleanup.length) await rm(cleanup.pop()!, { recursive: true, force: true })
})

async function age(dir: string): Promise<void> {
  await Promise.all(names.map((n) => utimes(join(dir, n), OLD, OLD)))
}

/** A repo whose only commit and every file date from 2020. */
async function oldRepo(): Promise<string> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "gc-scan-")))
  cleanup.push(base)
  const dir = join(base, "repo")
  await mkdir(join(dir, "src"), { recursive: true })
  await execGit(dir, ["init", "-q", "-b", "main"])
  await execGit(dir, ["config", "user.email", "t@example.com"])
  await execGit(dir, ["config", "user.name", "t"])
  await Promise.all(names.map((n) => writeFile(join(dir, n), "x\n")))
  await execGit(dir, ["add", "."])
  const env = { GIT_COMMITTER_DATE: OLD.toISOString(), GIT_AUTHOR_DATE: OLD.toISOString() }
  const commit = await execArgv("git", ["-C", dir, "commit", "-q", "-m", "init"], dir, { env })
  expect(commit.exitCode).toBe(0)
  await age(dir)
  return dir
}

describe("content activity scan", () => {
  it("stats no file on the caller's event loop", async () => {
    const dir = await oldRepo()
    statCalls.paths = []
    expect(await worktreeContentActivityMs(dir, dir)).toBe(OLD.getTime())
    expect(statCalls.paths).toEqual([])
  })

  it("sees a single recent write among many old files, wherever it is in the list", async () => {
    const dir = await oldRepo()
    for (const name of [names[0]!, names[FILES - 1]!]) {
      await age(dir)
      const at = new Date(Date.now() - 1_000)
      await utimes(join(dir, name), at, at)
      expect(Math.abs((await worktreeContentActivityMs(dir, dir))! - at.getTime())).toBeLessThan(5)
    }
  })

  it("a file deleted since the listing carries no signal", async () => {
    const dir = await oldRepo()
    await rm(join(dir, names[3]!))
    expect(await worktreeContentActivityMs(dir, dir)).toBe(OLD.getTime())
  })

  it("answers null, not the old commit date, when the file list cannot be read", async () => {
    const dir = await oldRepo()
    await writeFile(join(dir, ".git", "index"), "not an index")
    expect(await worktreeContentActivityMs(dir, dir)).toBeNull()
  })

  it.skipIf(isRoot || process.platform === "win32")("answers null when a listed file cannot be stat'ed", async () => {
    const dir = await oldRepo()
    await chmod(join(dir, "src"), 0o000)
    try {
      expect(await worktreeContentActivityMs(dir, dir)).toBeNull()
    } finally {
      await chmod(join(dir, "src"), 0o755)
    }
  })

  it("reports a list longer than the cap, and only then", async () => {
    const dir = await oldRepo()
    const list = names.map((n) => `${n}\0`).join("")
    expect(await newestMtimeOf(dir, list, FILES)).toEqual({
      newestMs: OLD.getTime(),
      files: FILES,
      truncated: false,
      unreadable: false,
    })
    expect(await newestMtimeOf(dir, list, FILES - 1)).toMatchObject({ files: FILES - 1, truncated: true })
    expect(await newestMtimeOf(dir, "", FILES)).toMatchObject({ newestMs: null, files: 0 })
  })

  it("stops and rejects when the ambient deadline fires", async () => {
    const dir = await oldRepo()
    const list = `${names[0]}\0`.repeat(2_000_000)
    const controller = new AbortController()
    const scan = withExecDeadline(controller.signal, () => newestMtimeOf(dir, list, Infinity))
    controller.abort()
    await expect(scan).rejects.toThrow(/exited early/)
    await expect(withExecDeadline(controller.signal, () => newestMtimeOf(dir, "", 1))).rejects.toThrow(/aborted/)
  })

  it("planGc holds the recently edited worktree and not the idle one", async () => {
    const dir = await oldRepo()
    const idle = join(dir, "..", "idle")
    const edited = join(dir, "..", "edited")
    for (const [path, branch] of [[idle, "idle"], [edited, "edited"]] as const) {
      await execGit(dir, ["worktree", "add", "-q", "-b", branch, path])
      await age(path)
    }
    const now = new Date()
    await utimes(join(edited, names[7]!), now, now)
    const forge: ForgeClient = {
      pullRequestsForBranch: async () => [],
      pullRequestsForCommit: async () => [],
      ensurePullHeadFetched: async () => {},
    }
    const plan = await planGc({
      repoRoot: dir,
      repoName: "test-repo",
      forge,
      memo: new InMemoryVerdictMemoStore(),
      defaultBranchRef: "main",
      sessionsPath: join(dir, "..", "no-sessions.json"),
      minIdleHours: 48,
    })
    const byName = (name: string) => plan.find((e) => e.path.endsWith(`/${name}`))
    expect(byName("edited")).toMatchObject({ class: "hold", holdReason: "recent-activity" })
    expect(byName("idle")?.holdReason).toBeUndefined()
  })
})
