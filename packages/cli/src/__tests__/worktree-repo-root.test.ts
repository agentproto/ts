import { describe, it, expect, afterEach, vi } from "vitest"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"
import { realpathSync } from "node:fs"
import {
  repoRootOf,
  repoRootFailure,
  runWorktree,
  makeWorktreeStatusLister,
  makeWorktreeGcRunner,
  makeSandboxCheckpointGcRunner,
} from "../commands/worktree.js"

const cleanupPaths: string[] = []

afterEach(async () => {
  for (const p of cleanupPaths.splice(0)) {
    await rm(p, { recursive: true, force: true }).catch(() => {})
  }
})

function git(cwd: string, ...args: string[]): void {
  const res = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" })
  if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`)
}

async function makeRepo(): Promise<string> {
  // realpath so macOS /var → /private/var symlinking doesn't defeat equality.
  const root = realpathSync(await mkdtemp(join(tmpdir(), "wt-root-")))
  cleanupPaths.push(root)
  git(root, "init", "-q")
  git(root, "config", "user.email", "t@t.t")
  git(root, "config", "user.name", "t")
  await writeFile(join(root, "f"), "x")
  git(root, "add", ".")
  git(root, "commit", "-q", "-m", "init")
  return root
}

describe("repoRootOf", () => {
  // The regression: from a LINKED worktree, `git rev-parse --show-toplevel`
  // returns the worktree's OWN path, not the main repo — so archive teardown
  // then ran git with a cwd that vanished on removal (spawn ENOENT). The fix
  // resolves the MAIN repo via --git-common-dir, which must hold from inside a
  // linked worktree AND (relative-path trap) from a subdirectory of the main.
  it("returns the MAIN repo root from inside a linked worktree", async () => {
    const root = await makeRepo()
    const wt = join(root, "_wt", "feature")
    git(root, "worktree", "add", "-q", wt, "-b", "feature")

    // The whole point: NOT the worktree path.
    expect(repoRootOf(wt)).toBe(root)
    expect(repoRootOf(wt)).not.toBe(realpathSync(wt))
  })

  it("returns the main repo root from the main worktree and its subdirs", async () => {
    const root = await makeRepo()
    const sub = join(root, "packages")
    git(root, "worktree", "list") // no-op sanity
    await writeFile(join(root, "f2"), "y")
    // from the repo root
    expect(repoRootOf(root)).toBe(root)
    // from a subdirectory — guards the --path-format=absolute relative trap
    await import("node:fs/promises").then(m => m.mkdir(sub, { recursive: true }))
    expect(repoRootOf(sub)).toBe(root)
  })
})

function captureStderr(): { chunks: string[]; restore: () => void } {
  const chunks: string[] = []
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    chunks.push(String(chunk))
    return true
  })
  return { chunks, restore: () => spy.mockRestore() }
}

async function makeOutsideDir(): Promise<string> {
  const dir = realpathSync(await mkdtemp(join(tmpdir(), "wt-outside-")))
  cleanupPaths.push(dir)
  return dir
}

async function withEmptyPath<T>(fn: () => Promise<T>): Promise<T> {
  const previous = process.env.PATH
  process.env.PATH = ""
  try {
    return await fn()
  } finally {
    if (previous === undefined) delete process.env.PATH
    else process.env.PATH = previous
  }
}

describe("repoRootFailure", () => {
  it("returns the root when the directory is inside a repo", async () => {
    const root = await makeRepo()
    expect(repoRootFailure(root)).toMatchObject({ root, dir: root })
  })

  it("distinguishes a directory outside a repo from missing git", async () => {
    const root = await makeRepo()
    const outside = await makeOutsideDir()

    const notRepo = repoRootFailure(outside)
    expect(notRepo.root).toBeUndefined()
    expect(notRepo.reason).toBe("not_repo")
    expect(notRepo.dir).toBe(outside)
    expect(notRepo.stderr).toContain("not a git repository")

    const missingGit = await withEmptyPath(async () => repoRootFailure(root))
    expect(missingGit.root).toBeUndefined()
    expect(missingGit.reason).toBe("git_missing")
    expect(missingGit.dir).toBe(root)

    // The wrapper still reports null for both, but callers now have the cause.
    expect(repoRootOf(outside)).toBeNull()
    expect(missingGit.reason).not.toBe(notRepo.reason)
  })
})

describe("worktree commands report the repo resolution cause", () => {
  it("prints distinct directory + cause + --repo messages for outside-repo vs missing git", async () => {
    const root = await makeRepo()
    const outside = await makeOutsideDir()
    const err = captureStderr()
    try {
      const outsideCode = await runWorktree(["ls", "--repo", outside])
      expect(outsideCode).toBe(2)
      const outsideText = err.chunks.join("")
      expect(outsideText).toContain(outside)
      expect(outsideText).toContain("not inside a git repository")
      expect(outsideText).toContain("--repo")

      err.chunks.length = 0
      const missingCode = await withEmptyPath(() => runWorktree(["ls", "--repo", root]))
      expect(missingCode).toBe(2)
      const missingText = err.chunks.join("")
      expect(missingText).toContain(root)
      expect(missingText).toContain("git is not installed")
      expect(missingText).toContain("--repo")
      expect(missingText).not.toContain("not inside a git repository")
      expect(missingText).not.toBe(outsideText)
    } finally {
      err.restore()
    }
  })

  it("gives the same cause in daemon/MCP resolution errors", async () => {
    const outside = await makeOutsideDir()

    await expect(makeWorktreeStatusLister()(outside)).rejects.toThrow(/worktree_status.*not inside a git repository.*--repo/s)
    await expect(
      makeWorktreeGcRunner()({
        repoRoot: outside,
        apply: false,
        salvageDirty: false,
        includeDetached: false,
        protectedPaths: [],
      }),
    ).rejects.toThrow(/worktree_gc.*not inside a git repository.*--repo/s)
    await expect(makeSandboxCheckpointGcRunner()({ repoRoot: outside, apply: false })).rejects.toThrow(
      /sandbox_checkpoint_gc.*not inside a git repository.*--repo/s,
    )

    await withEmptyPath(async () => {
      await expect(makeWorktreeStatusLister()(outside)).rejects.toThrow(/worktree_status.*git is not installed.*--repo/s)
      await expect(
        makeWorktreeGcRunner()({
          repoRoot: outside,
          apply: false,
          salvageDirty: false,
          includeDetached: false,
          protectedPaths: [],
        }),
      ).rejects.toThrow(/worktree_gc.*git is not installed.*--repo/s)
      await expect(makeSandboxCheckpointGcRunner()({ repoRoot: outside, apply: false })).rejects.toThrow(
        /sandbox_checkpoint_gc.*git is not installed.*--repo/s,
      )
    })
  })
})
