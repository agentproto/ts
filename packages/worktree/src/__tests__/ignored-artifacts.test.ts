/**
 * `ignored-artifacts.ts` — the vocabulary that lets gc see gitignored files
 * without treating `node_modules` as precious. Real-git fixtures (same
 * posture as gc.test.ts): the ignored listing and the `check-ignore` filter
 * are git behaviors, so every list test drives a real repo.
 */
import { describe, it, expect, afterEach } from "vitest"
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { execGit } from "../exec.js"
import {
  DEFAULT_GC_IGNORED_ARTIFACTS,
  isArtifactBasename,
  listIgnoredEntries,
  listPreciousIgnoredEntries,
  preciousIgnoredEntries,
  resolveGcIgnoredArtifacts,
} from "../ignored-artifacts.js"

const cleanupPaths: string[] = []
afterEach(async () => {
  while (cleanupPaths.length) {
    const p = cleanupPaths.pop()!
    await rm(p, { recursive: true, force: true })
  }
})

describe("isArtifactBasename", () => {
  it("matches literal names exactly, never as a substring", () => {
    expect(isArtifactBasename("node_modules", ["node_modules"])).toBe(true)
    expect(isArtifactBasename("dist", ["dist"])).toBe(true)
    expect(isArtifactBasename("mydist", ["dist"])).toBe(false)
    expect(isArtifactBasename("distx", ["dist"])).toBe(false)
  })

  it("matches *.ext globs on the whole basename of a FILE", () => {
    expect(isArtifactBasename("app.log", ["*.log"])).toBe(true)
    expect(isArtifactBasename("a.b.log", ["*.log"])).toBe(true)
    expect(isArtifactBasename("app.log.txt", ["*.log"])).toBe(false)
    expect(isArtifactBasename("log", ["*.log"])).toBe(false)
  })

  it("an *.ext glob never licenses a whole DIRECTORY — a dir named audit.log/ keeps", () => {
    expect(isArtifactBasename("audit.log", ["*.log"], { isDirectory: true })).toBe(false)
    expect(isArtifactBasename("node_modules", ["node_modules"], { isDirectory: true })).toBe(true)
    expect(preciousIgnoredEntries(["audit.log/"], [...DEFAULT_GC_IGNORED_ARTIFACTS])).toEqual(["audit.log/"])
  })

  it("an empty pattern list keeps everything", () => {
    expect(isArtifactBasename("node_modules", [])).toBe(false)
    expect(isArtifactBasename("dist", [])).toBe(false)
  })

  it("the default list covers the well-known artifacts and nothing data-like", () => {
    for (const name of ["node_modules", "dist", "build", ".turbo", ".cache", "coverage", "__pycache__", ".venv"]) {
      expect(isArtifactBasename(name, [...DEFAULT_GC_IGNORED_ARTIFACTS])).toBe(true)
    }
    for (const name of ["data", "secrets", ".env", "notes", "backups", "config"]) {
      expect(isArtifactBasename(name, [...DEFAULT_GC_IGNORED_ARTIFACTS])).toBe(false)
    }
  })
})

describe("resolveGcIgnoredArtifacts", () => {
  it("undefined → the default baseline, an explicit list (even []) is taken literally", () => {
    expect(resolveGcIgnoredArtifacts(undefined)).toBe(DEFAULT_GC_IGNORED_ARTIFACTS)
    expect(resolveGcIgnoredArtifacts([])).toEqual([])
    expect(resolveGcIgnoredArtifacts(["my-cache"])).toEqual(["my-cache"])
  })
})

describe("preciousIgnoredEntries", () => {
  const defaults = [...DEFAULT_GC_IGNORED_ARTIFACTS]

  it("keeps a collapsed data/ unit, drops artifact units", () => {
    const entries = ["node_modules/", "dist/", "data/"]
    expect(preciousIgnoredEntries(entries, defaults)).toEqual(["data/"])
  })

  it("matches by basename wherever the ignored unit sits", () => {
    const entries = ["packages/", "packages/foo/", "packages/foo/node_modules/"]
    expect(preciousIgnoredEntries(entries, defaults)).toEqual([])
  })

  it("keeps build/data/ when only data/ is ignored — build the name is not enough", () => {
    const entries = ["build/data/"]
    expect(preciousIgnoredEntries(entries, defaults)).toEqual(["build/data/"])
  })

  it("treats a directory whose listed ignored content is all artifacts as an artifact", () => {
    const entries = ["logs/", "logs/app.log"]
    expect(preciousIgnoredEntries(entries, defaults)).toEqual([])
  })

  it("keeps a mixed ignored tree when one non-artifact file is listed under it", () => {
    const entries = ["logs/", "logs/app.log", "logs/keep.json"]
    expect(preciousIgnoredEntries(entries, defaults)).toEqual(["logs/keep.json", "logs/"])
  })

  it("[] keeps every entry", () => {
    const entries = ["node_modules/", "data/"]
    expect(preciousIgnoredEntries(entries, [])).toEqual(["node_modules/", "data/"])
  })
})

describe("listIgnoredEntries / listPreciousIgnoredEntries (real git)", () => {
  async function makeRepo(): Promise<string> {
    const repo = await mkdtemp(join(tmpdir(), "wt-ignored-"))
    cleanupPaths.push(repo)
    await execGit(repo, ["init", "-b", "main"])
    await execGit(repo, ["config", "user.email", "t@e.com"])
    await execGit(repo, ["config", "user.name", "T"])
    await writeFile(join(repo, "README.md"), "hello\n")
    await writeFile(join(repo, ".gitignore"), "node_modules\ndata/\n*.log\nbuild/\n")
    await execGit(repo, ["add", "."])
    await execGit(repo, ["commit", "-m", "init"])
    await mkdir(join(repo, "node_modules"))
    await writeFile(join(repo, "node_modules", "dep.js"), "x\n")
    await mkdir(join(repo, "data"))
    await writeFile(join(repo, "data", "config.json"), "secret\n")
    await mkdir(join(repo, "logs"))
    await writeFile(join(repo, "logs", "app.log"), "line\n")
    await mkdir(join(repo, "packages", "foo", "node_modules"), { recursive: true })
    await writeFile(join(repo, "packages", "foo", "node_modules", "m.js"), "m\n")
    await mkdir(join(repo, "build"))
    await writeFile(join(repo, "build", "out.js"), "b\n")
    return repo
  }

  it("lists the ignored units and filters traversal parents out", async () => {
    const repo = await makeRepo()
    const entries = await listIgnoredEntries(repo, repo)
    expect(entries).toContain("node_modules/")
    expect(entries).toContain("data/")
    expect(entries).toContain("logs/app.log")
    expect(entries).toContain("packages/foo/node_modules/")
    expect(entries).toContain("build/")
    // traversal parents are NOT ignored units
    expect(entries).not.toContain("packages/")
    expect(entries).not.toContain("packages/foo/")
    // the collapsed dir form of a *.log-only directory
    expect(entries).not.toContain("logs/")
  })

  it("keeps only the non-artifact entries with the default patterns", async () => {
    const repo = await makeRepo()
    expect(await listPreciousIgnoredEntries(repo, repo, [...DEFAULT_GC_IGNORED_ARTIFACTS])).toEqual(["data/"])
  })

  it("[] keeps every ignored entry", async () => {
    const repo = await makeRepo()
    const all = await listIgnoredEntries(repo, repo)
    expect((await listPreciousIgnoredEntries(repo, repo, [])).sort()).toEqual([...all].sort())
  })

  it("a path containing a NEWLINE is listed and kept — NUL delimiters end to end", async () => {
    const repo = await makeRepo()
    await writeFile(join(repo, ".gitignore"), "node_modules\ndata/\n*.log\nbuild/\nweird*\n")
    // A newline is a legal (if hostile) path byte; splitting the check-ignore
    // answer on newlines would silently drop this file and let its bytes be
    // reclaimed as "clean".
    const weird = join(repo, "weird\nsecret.json")
    await writeFile(weird, "irreplaceable\n")

    const entries = await listIgnoredEntries(repo, repo)
    expect(entries).toContain("weird\nsecret.json")
    const precious = await listPreciousIgnoredEntries(repo, repo, [...DEFAULT_GC_IGNORED_ARTIFACTS])
    expect(precious.sort()).toEqual(["data/", "weird\nsecret.json"].sort())
  })
})

describe("path-glob artifact patterns", () => {
  it("matches relative path globs and everything under a matching ancestor", async () => {
    const { isArtifactEntry } = await import("../ignored-artifacts.js")
    expect(isArtifactEntry(".husky/_/", [".husky/_"])).toBe(true)
    expect(isArtifactEntry("envs/prod/.env.local", ["envs/**/.env.local"])).toBe(true)
    expect(isArtifactEntry("envs/.env.local", ["envs/**/.env.local"])).toBe(true)
    expect(isArtifactEntry("projects/agentproto/ts/dist/", ["projects/agentproto/*"])).toBe(true)
    expect(isArtifactEntry("projects/other/ts/", ["projects/agentproto/*"])).toBe(false)
    expect(isArtifactEntry("data/", [".husky/_", "envs/**/.env.local"])).toBe(false)
  })

  it("keeps `.pnpm-vstores` in the default baseline", () => {
    expect(DEFAULT_GC_IGNORED_ARTIFACTS).toContain(".pnpm-vstores")
  })
})

describe("isArtifactEntry path globs in the mtime walk vocabulary", () => {
  it("matches directory entries given with a trailing slash", async () => {
    const { isArtifactEntry } = await import("../ignored-artifacts.js")
    expect(isArtifactEntry(".husky/_/", [".husky/_"])).toBe(true)
    expect(isArtifactEntry("envs/a/.env.local", ["envs/**/.env.local"])).toBe(true)
  })
})
