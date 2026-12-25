import { afterEach, describe, expect, it, vi } from "vitest"
import { access, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runTool } from "@agentproto/driver"
import { provisionWorktreeTool } from "../tools/index.js"
import { worktreeProvider } from "../provider/worktree-provider.js"
import { execArgv, execGit } from "../exec.js"
import { runWithProvisionContext, type ProvisionProgress } from "../provision-scheduler.js"

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  )

describe("worktree.provision under .git/config lock contention (real git)", () => {
  const cleanup: string[] = []

  afterEach(async () => {
    vi.unstubAllEnvs()
    while (cleanup.length) await rm(cleanup.pop()!, { recursive: true, force: true })
  })

  /** A repo with an `origin/main` ref, so `worktree add -b` writes tracking config. */
  async function makeRepo(): Promise<{ repoRoot: string; scratch: string; lock: string }> {
    const root = await realpath(await mkdtemp(join(tmpdir(), "wt-lock-")))
    cleanup.push(root)
    const upstream = join(root, "upstream")
    const repoRoot = join(root, "repo")
    await execGit(root, ["init", "-b", "main", upstream])
    await execGit(upstream, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "init",
    ])
    await execGit(root, ["clone", upstream, repoRoot])
    return { repoRoot, scratch: root, lock: join(repoRoot, ".git", "config.lock") }
  }

  const provision = (repoRoot: string, scratch: string, slug: string) =>
    runTool({
      tool: provisionWorktreeTool,
      candidates: [worktreeProvider],
      input: { repoRoot, slug, dir: join(scratch, slug) },
    })

  const branchExists = async (repoRoot: string, branch: string): Promise<boolean> =>
    (await execArgv("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], repoRoot)).exitCode === 0

  it("waits for another process's config lock and still sets the upstream", async () => {
    const { repoRoot, scratch, lock } = await makeRepo()
    await writeFile(lock, "")
    const release = setTimeout(() => void rm(lock), 300)
    try {
      const { cwd, branch } = await provision(repoRoot, scratch, "waits")
      const upstream = await execGit(cwd, ["rev-parse", "--abbrev-ref", `${branch}@{upstream}`])
      expect(upstream.stdout.trim()).toBe("origin/main")
    } finally {
      clearTimeout(release)
    }
  })

  it("pins git's messages to English, so the lock error is recognised in any locale", async () => {
    vi.stubEnv("LANGUAGE", "fr")
    const { repoRoot, scratch } = await makeRepo()
    const seen = join(scratch, "language")
    await writeFile(join(repoRoot, ".git", "hooks", "post-checkout"), `#!/bin/sh\nprintf %s "$LANGUAGE" > '${seen}'\n`, {
      mode: 0o755,
    })
    await provision(repoRoot, scratch, "language-pin")
    expect(await readFile(seen, "utf8")).toBe("C")
  })

  it("creates nothing when the provisioning was cancelled beforehand", async () => {
    const { repoRoot, scratch } = await makeRepo()
    const progress: ProvisionProgress[] = []
    await expect(
      runWithProvisionContext({ signal: AbortSignal.abort(), onProgress: (p) => progress.push(p) }, () =>
        provision(repoRoot, scratch, "early"),
      ),
    ).rejects.toThrow(/cancelled/)
    expect(progress).toEqual([{ kind: "done", outcome: "cancelled" }])
    expect(await branchExists(repoRoot, "wt/early")).toBe(false)
    expect(await exists(join(scratch, "early"))).toBe(false)
  })

  it("gives up after a bounded wait, keeping the foreign lock and leaving no branch or worktree", async () => {
    const { repoRoot, scratch, lock } = await makeRepo()
    await writeFile(lock, "")

    await expect(provision(repoRoot, scratch, "stuck")).rejects.toThrow(/could not lock config file/)

    expect(await exists(lock)).toBe(true)
    expect(await branchExists(repoRoot, "wt/stuck")).toBe(false)
    expect(await exists(join(scratch, "stuck"))).toBe(false)
    const list = await execGit(repoRoot, ["worktree", "list", "--porcelain"])
    expect(list.stdout).not.toContain("stuck")
  }, 20_000)

  it("stops waiting when the provisioning is cancelled", async () => {
    const { repoRoot, scratch, lock } = await makeRepo()
    await writeFile(lock, "")
    const controller = new AbortController()
    const progress: ProvisionProgress[] = []
    const abort = setTimeout(() => controller.abort(), 200)
    try {
      await expect(
        runWithProvisionContext({ signal: controller.signal, onProgress: (p) => progress.push(p) }, () =>
          provision(repoRoot, scratch, "cancelled"),
        ),
      ).rejects.toThrow(/cancelled/)
      expect(progress).toEqual([{ kind: "done", outcome: "cancelled" }])
    } finally {
      clearTimeout(abort)
    }
    expect(await branchExists(repoRoot, "wt/cancelled")).toBe(false)
  })

  it("does not touch a branch that already existed", async () => {
    const { repoRoot, scratch } = await makeRepo()
    await execGit(repoRoot, ["branch", "wt/taken"])
    await expect(provision(repoRoot, scratch, "taken")).rejects.toThrow(/already exists/)
    expect(await branchExists(repoRoot, "wt/taken")).toBe(true)
  })

  it("lets parallel provisionings of one repo all succeed", async () => {
    const { repoRoot, scratch } = await makeRepo()
    const slugs = Array.from({ length: 8 }, (_, i) => `parallel-${i}`)
    const settled = await Promise.allSettled(slugs.map((slug) => provision(repoRoot, scratch, slug)))
    expect(settled.filter((result) => result.status === "rejected")).toEqual([])
  }, 20_000)
})
