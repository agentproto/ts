import { describe, it, expect, afterEach, vi } from "vitest"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir, homedir } from "node:os"
import { join, basename } from "node:path"
import { spawnSync } from "node:child_process"
import { realpathSync } from "node:fs"
import { runWorktree, resolveWorktreesRoot } from "../commands/worktree.js"
import {
  readWorktreeMarker,
  resolveWorktreesTurboCacheDir,
  WORKTREES_TURBO_CACHE_DIR_ENV,
} from "@agentproto/worktree"

const cleanupPaths: string[] = []

afterEach(async () => {
  delete process.env["AGENTPROTO_WORKTREES_ROOT"]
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
  const root = realpathSync(await mkdtemp(join(tmpdir(), "wt-new-repo-")))
  cleanupPaths.push(root)
  git(root, "init", "-q", "-b", "main")
  git(root, "config", "user.email", "t@t.t")
  git(root, "config", "user.name", "t")
  await writeFile(join(root, "f"), "x")
  git(root, "add", ".")
  git(root, "commit", "-q", "-m", "init")
  return root
}

/** Capture stdout writes into an array. */
function captureStdout(): { chunks: string[]; restore: () => void } {
  const chunks: string[] = []
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    chunks.push(String(chunk))
    return true
  })
  return { chunks, restore: () => spy.mockRestore() }
}

function captureStderr(): { chunks: string[]; restore: () => void } {
  const chunks: string[] = []
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    chunks.push(String(chunk))
    return true
  })
  return { chunks, restore: () => spy.mockRestore() }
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

describe("resolveWorktreesRoot — flag > env > config.json > default (config.ts's resolution order)", () => {
  it("the --root flag wins over env, config, and the default", async () => {
    process.env["AGENTPROTO_WORKTREES_ROOT"] = "/env/root"
    expect(await resolveWorktreesRoot("/flag/root")).toBe(join("/flag/root"))
  })

  it("the env var wins over config.json and the default when no flag is given", async () => {
    process.env["AGENTPROTO_WORKTREES_ROOT"] = "/env/root"
    expect(await resolveWorktreesRoot(undefined)).toBe(join("/env/root"))
  })

  it("config.json's worktrees.root wins over the hardcoded default", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wt-new-cfg-"))
    cleanupPaths.push(dir)
    const configPath = join(dir, "config.json")
    await writeFile(configPath, JSON.stringify({ worktrees: { root: "/cfg/root" } }))
    expect(await resolveWorktreesRoot(undefined, configPath)).toBe(join("/cfg/root"))
  })

  it("falls back to ~/.agentproto/worktrees when nothing is set — a real root, not merely 'unconfigured'", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wt-new-cfg-"))
    cleanupPaths.push(dir)
    const configPath = join(dir, "missing-config.json")
    expect(await resolveWorktreesRoot(undefined, configPath)).toBe(join(homedir(), ".agentproto", "worktrees"))
  })
})

describe("agentproto worktree new", () => {
  it("creates <root>/<repoName>/<slug> on branch wt/<slug>, and writes the provenance marker", { timeout: 15_000 }, async () => {
    const repoRoot = await makeRepo()
    const root = await mkdtemp(join(tmpdir(), "wt-new-root-"))
    cleanupPaths.push(root)

    const out = captureStdout()
    let code: number
    try {
      code = await runWorktree(["new", "my-feature", "--repo", repoRoot, "--root", root, "--base", "main", "--json"])
    } finally {
      out.restore()
    }
    expect(code).toBe(0)

    const expectedDir = join(root, basename(repoRoot), "my-feature")
    const result = JSON.parse(out.chunks.join(""))
    expect(result).toEqual({ cwd: expectedDir, branch: "wt/my-feature" })

    const branchRes = spawnSync("git", ["-C", expectedDir, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" })
    expect(branchRes.stdout.trim()).toBe("wt/my-feature")

    const marker = await readWorktreeMarker(repoRoot, expectedDir)
    expect(marker).not.toBeNull()
    expect(marker?.worktreeId).toMatch(/^wt_/)
  })

  it("--branch overrides the default wt/<slug> branch naming", { timeout: 15_000 }, async () => {
    const repoRoot = await makeRepo()
    const root = await mkdtemp(join(tmpdir(), "wt-new-root-"))
    cleanupPaths.push(root)

    const out = captureStdout()
    let code: number
    try {
      code = await runWorktree([
        "new",
        "my-feature",
        "--repo",
        repoRoot,
        "--root",
        root,
        "--base",
        "main",
        "--branch",
        "feat/renamed",
        "--json",
      ])
    } finally {
      out.restore()
    }
    expect(code).toBe(0)
    const result = JSON.parse(out.chunks.join(""))
    expect(result.branch).toBe("feat/renamed")
  })

  it("fails with a usage error when the slug is missing", { timeout: 15_000 }, async () => {
    const repoRoot = await makeRepo()
    const code = await runWorktree(["new", "--repo", repoRoot])
    expect(code).toBe(2)
  })

  it("prints the resolved TURBO_CACHE_DIR so a later manual build can reuse it", { timeout: 15_000 }, async () => {
    const repoRoot = await makeRepo()
    const root = await mkdtemp(join(tmpdir(), "wt-new-root-"))
    cleanupPaths.push(root)
    process.env[WORKTREES_TURBO_CACHE_DIR_ENV] = "/pinned/turbo-cache-for-test"
    const expected = resolveWorktreesTurboCacheDir()

    const out = captureStdout()
    let code: number
    try {
      code = await runWorktree(["new", "my-feature", "--repo", repoRoot, "--root", root, "--base", "main"])
    } finally {
      out.restore()
      delete process.env[WORKTREES_TURBO_CACHE_DIR_ENV]
    }
    expect(code).toBe(0)
    expect(expected).toBe("/pinned/turbo-cache-for-test")
    expect(out.chunks.join("")).toContain(expected)
  })

  it("reports directory, cause and --repo distinctly for outside-repo vs missing git", { timeout: 15_000 }, async () => {
    const outside = realpathSync(await mkdtemp(join(tmpdir(), "wt-new-outside-")))
    cleanupPaths.push(outside)
    const err = captureStderr()
    try {
      const outsideCode = await runWorktree(["new", "my-feature", "--repo", outside])
      expect(outsideCode).toBe(2)
      const outsideText = err.chunks.join("")
      expect(outsideText).toContain(outside)
      expect(outsideText).toContain("not inside a git repository")
      expect(outsideText).toContain("--repo")

      err.chunks.length = 0
      const missingCode = await withEmptyPath(() => runWorktree(["new", "my-feature", "--repo", outside]))
      expect(missingCode).toBe(2)
      const missingText = err.chunks.join("")
      expect(missingText).toContain(outside)
      expect(missingText).toContain("git is not installed")
      expect(missingText).toContain("--repo")
      expect(missingText).not.toContain("not inside a git repository")
      expect(missingText).not.toBe(outsideText)
    } finally {
      err.restore()
    }
  })

  it("--json output stays cwd/branch only, no turbo cache field added", { timeout: 15_000 }, async () => {
    const repoRoot = await makeRepo()
    const root = await mkdtemp(join(tmpdir(), "wt-new-root-"))
    cleanupPaths.push(root)

    const out = captureStdout()
    let code: number
    try {
      code = await runWorktree(["new", "my-feature", "--repo", repoRoot, "--root", root, "--base", "main", "--json"])
    } finally {
      out.restore()
    }
    expect(code).toBe(0)
    expect(JSON.parse(out.chunks.join(""))).toEqual({
      cwd: join(root, basename(repoRoot), "my-feature"),
      branch: "wt/my-feature",
    })
  })
})
