import { describe, it, expect, vi, afterEach } from "vitest"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runBranch, parseScopes, makeBranchGcRunner } from "../commands/branch.js"

describe("agentproto branch", () => {
  it("parseScopes validates kinds", () => {
    expect(parseScopes(undefined)).toBeUndefined()
    expect(parseScopes("local, orphan")).toEqual(["local", "orphan"])
    expect(() => parseScopes("local,tags")).toThrow(/unknown scope "tags"/)
  })

  it("--apply without --scopes is refused before anything runs", async () => {
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
    try {
      expect(await runBranch(["gc", "--apply", "--repo", process.cwd()])).toBe(2)
      expect(err.mock.calls.map(c => String(c[0])).join("")).toContain("--apply requires --scopes")
    } finally {
      err.mockRestore()
    }
  })

  it("prints usage and rejects unknown subcommands", async () => {
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true)
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
    try {
      expect(await runBranch(["--help"])).toBe(0)
      expect(out.mock.calls.map(c => String(c[0])).join("")).toContain("review-queue")
      expect(await runBranch(["prune"])).toBe(2)
    } finally {
      out.mockRestore()
      err.mockRestore()
    }
  })

  describe("fetch opt-out reaches the engine", () => {
    const dirs: string[] = []
    afterEach(() => {
      while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true })
    })
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe" }).toString()

    /** A repo whose origin is unreachable, fetched once while it still was. */
    function repoWithDeadOrigin(): string {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "branch-cmd-")))
      dirs.push(root)
      const bare = join(root, "origin.git")
      const repo = join(root, "repo")
      execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare])
      execFileSync("git", ["init", "-q", "-b", "main", repo])
      git(repo, "config", "user.email", "t@e.com")
      git(repo, "config", "user.name", "T")
      git(repo, "commit", "-q", "--allow-empty", "-m", "init")
      git(repo, "remote", "add", "origin", bare)
      git(repo, "push", "-q", "origin", "main")
      git(repo, "fetch", "-q", "origin")
      git(repo, "remote", "set-url", "origin", join(root, "gone.git"))
      return repo
    }

    it("--no-fetch skips the fetch (fetched null) where the default attempts it (fetched false)", async () => {
      const repo = repoWithDeadOrigin()
      const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true)
      try {
        expect(await runBranch(["gc", "--repo", repo, "--json", "--no-fetch"])).toBe(0)
        expect(await runBranch(["gc", "--repo", repo, "--json"])).toBe(0)
        const [skipped, attempted] = out.mock.calls.map(c => JSON.parse(String(c[0])).plan)
        expect(skipped.fetched).toBeNull()
        expect(skipped.base).toBe("origin/main")
        expect(attempted.fetched).toBe(false)
        expect(attempted.remoteFreshness.reason).toContain("git fetch --prune origin failed")
      } finally {
        out.mockRestore()
      }
    })

    it("the daemon runner passes `fetch: false` and `maxFetchAgeHours` through", async () => {
      const repo = repoWithDeadOrigin()
      const run = makeBranchGcRunner()
      const res = (await run({ repoRoot: repo, apply: false, includeReviewed: false, fetch: false, maxFetchAgeHours: 0 })) as {
        plan: { fetched: boolean | null; maxFetchAgeHours: number; remoteFreshness: { fresh: boolean } }
      }
      expect(res.plan.fetched).toBeNull()
      expect(res.plan.maxFetchAgeHours).toBe(0)
      // A 0 h threshold: even a FETCH_HEAD written moments ago is too old.
      expect(res.plan.remoteFreshness.fresh).toBe(false)
    })
  })
})
