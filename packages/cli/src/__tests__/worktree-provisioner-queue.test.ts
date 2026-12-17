import { describe, it, expect, afterEach, vi } from "vitest"
import { access, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { realpathSync } from "node:fs"
import { spawnSync } from "node:child_process"
import {
  DEFAULT_PROVISION_CONCURRENCY,
  DEFAULT_PROVISION_LIMITS,
  DEFAULT_PROVISION_MAX_MS,
  DEFAULT_PROVISION_STALL_TIMEOUT_MS,
  PROVISION_CONCURRENCY_ENV,
  PROVISION_MAX_ENV,
  PROVISION_STALL_TIMEOUT_ENV,
  ProvisionCancelledError,
  provisionScheduler,
} from "@agentproto/worktree"
import {
  DEFAULT_WORKTREE_PROVISION_CONCURRENCY,
  DEFAULT_WORKTREE_PROVISION_MAX_MS,
  DEFAULT_WORKTREE_PROVISION_STALL_TIMEOUT_MS,
  WORKTREE_PROVISION_CONCURRENCY_ENV,
  WORKTREE_PROVISION_MAX_ENV,
  WORKTREE_PROVISION_STALL_TIMEOUT_ENV,
  type WorktreeProvisionProgress,
} from "@agentproto/runtime"
import { makeWorktreeProvisioner } from "../commands/worktree.js"

const cleanup: string[] = []

afterEach(async () => {
  delete process.env["AGENTPROTO_WORKTREES_ROOT"]
  delete process.env[PROVISION_CONCURRENCY_ENV]
  delete process.env[PROVISION_STALL_TIMEOUT_ENV]
  delete process.env[PROVISION_MAX_ENV]
  provisionScheduler.configure(DEFAULT_PROVISION_LIMITS)
  for (const p of cleanup.splice(0)) await rm(p, { recursive: true, force: true }).catch(() => {})
})

function git(cwd: string, ...args: string[]): void {
  const res = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" })
  if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`)
}

async function makeRepo(): Promise<string> {
  const root = realpathSync(await mkdtemp(join(tmpdir(), "wt-prov-repo-")))
  cleanup.push(root)
  git(root, "init", "-q", "-b", "main")
  git(root, "config", "user.email", "t@t.t")
  git(root, "config", "user.name", "t")
  await writeFile(join(root, "f"), "x")
  git(root, "add", ".")
  git(root, "commit", "-q", "-m", "init")
  return root
}

async function makeConfig(worktrees: Record<string, unknown>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "wt-prov-cfg-"))
  cleanup.push(dir)
  const path = join(dir, "config.json")
  await writeFile(path, JSON.stringify({ worktrees: { root: join(dir, "root"), ...worktrees } }))
  return path
}

describe("the runtime and worktree packages agree on the default provisioning cap", () => {
  it("DEFAULT_WORKTREE_PROVISION_CONCURRENCY === DEFAULT_PROVISION_CONCURRENCY", () => {
    expect(DEFAULT_WORKTREE_PROVISION_CONCURRENCY).toBe(DEFAULT_PROVISION_CONCURRENCY)
    expect(WORKTREE_PROVISION_CONCURRENCY_ENV).toBe(PROVISION_CONCURRENCY_ENV)
  })

  it("agree on the boot-bound defaults and env names", () => {
    expect(DEFAULT_WORKTREE_PROVISION_STALL_TIMEOUT_MS).toBe(DEFAULT_PROVISION_STALL_TIMEOUT_MS)
    expect(DEFAULT_WORKTREE_PROVISION_MAX_MS).toBe(DEFAULT_PROVISION_MAX_MS)
    expect(WORKTREE_PROVISION_STALL_TIMEOUT_ENV).toBe(PROVISION_STALL_TIMEOUT_ENV)
    expect(WORKTREE_PROVISION_MAX_ENV).toBe(PROVISION_MAX_ENV)
  })
})

describe("makeWorktreeProvisioner and the provisioning queue", () => {
  it("applies worktrees.provisionConcurrency from config.json to the scheduler", { timeout: 20_000 }, async () => {
    const repoRoot = await makeRepo()
    const configPath = await makeConfig({ provisionConcurrency: 5 })
    const provision = makeWorktreeProvisioner(configPath)
    const out = await provision({ cwd: repoRoot, slug: "cfg-applied", base: "main" })
    expect(out.isolated).toBe(true)
    expect(provisionScheduler.snapshot().limit).toBe(5)
  })

  it("the env var wins over config.json", { timeout: 20_000 }, async () => {
    const repoRoot = await makeRepo()
    const configPath = await makeConfig({ provisionConcurrency: 5 })
    process.env[PROVISION_CONCURRENCY_ENV] = "1"
    await makeWorktreeProvisioner(configPath)({ cwd: repoRoot, slug: "env-wins", base: "main" })
    expect(provisionScheduler.snapshot().limit).toBe(1)
  })

  it("an unreadable config falls back to the default cap instead of failing provisioning", { timeout: 20_000 }, async () => {
    const repoRoot = await makeRepo()
    const dir = await mkdtemp(join(tmpdir(), "wt-prov-badcfg-"))
    cleanup.push(dir)
    const configPath = join(dir, "config.json")
    await writeFile(configPath, "{ not json")
    process.env["AGENTPROTO_WORKTREES_ROOT"] = join(dir, "root")
    const out = await makeWorktreeProvisioner(configPath)({ cwd: repoRoot, slug: "bad-cfg", base: "main" })
    expect(out.isolated).toBe(true)
    expect(provisionScheduler.snapshot().limit).toBe(DEFAULT_PROVISION_CONCURRENCY)
  })

  it("an already-aborted signal rejects with ProvisionCancelledError and never runs the setup hook", { timeout: 20_000 }, async () => {
    const repoRoot = await makeRepo()
    // A committed setup hook gives the provisioning a heavy phase to gate.
    await writeFile(join(repoRoot, "agentproto.json"), JSON.stringify({ worktree: { setup: "touch hook-ran" } }))
    git(repoRoot, "add", ".")
    git(repoRoot, "commit", "-q", "-m", "hook")
    const configPath = await makeConfig({})
    const ac = new AbortController()
    ac.abort()
    const progress: WorktreeProvisionProgress[] = []
    await expect(
      makeWorktreeProvisioner(configPath)({
        cwd: repoRoot,
        slug: "aborted",
        base: "main",
        signal: ac.signal,
        onProgress: p => progress.push(p),
      }),
    ).rejects.toBeInstanceOf(ProvisionCancelledError)
    expect(progress.at(-1)).toEqual({ kind: "done", outcome: "cancelled" })
    expect(provisionScheduler.snapshot()).toMatchObject({ running: 0, queued: 0 })
  })

  it("forwards progress reports to the caller's onProgress", { timeout: 20_000 }, async () => {
    const repoRoot = await makeRepo()
    const configPath = await makeConfig({})
    const progress: WorktreeProvisionProgress[] = []
    await makeWorktreeProvisioner(configPath)({ cwd: repoRoot, slug: "progress", base: "main", onProgress: p => progress.push(p) })
    expect(progress.at(-1)).toEqual({ kind: "done", outcome: "ok" })
  })

  it("returns sources ready while a worktree.setup-only repo runs its hook in the background", { timeout: 20_000 }, async () => {
    const repoRoot = await makeRepo()
    await writeFile(
      join(repoRoot, "agentproto.json"),
      JSON.stringify({ worktree: { setup: `node -e "require('node:fs').writeFileSync('hook-ran', 'yes')"` } }),
    )
    git(repoRoot, "add", ".")
    git(repoRoot, "commit", "-q", "-m", "setup hook")
    const out = await makeWorktreeProvisioner(await makeConfig({}))({
      cwd: repoRoot,
      slug: "setup-background",
      base: "main",
      adapter: "mock",
    })
    expect(out.isolated).toBe(true)
    if (!out.isolated) throw new Error("expected an isolated worktree")
    expect(out.preparation?.state).toMatchObject({ sources: "ready", deps: "queued" })
    const hookRan = await access(join(out.cwd, "hook-ran")).then(() => true, () => false)
    expect(hookRan).toBe(false)

    out.preparation!.start(new AbortController().signal, () => {})
    await vi.waitFor(() => {
      expect(out.preparation!.state).toMatchObject({ sources: "ready", deps: "ready", typescript: "ready" })
    }, { timeout: 10_000 })
    expect(await access(join(out.cwd, "hook-ran")).then(() => true, () => false)).toBe(true)
  })
})

describe("makeWorktreeProvisioner boot bounds (stall timeout and hard cap)", () => {
  async function repoWithHook(setup: string): Promise<string> {
    const repoRoot = await makeRepo()
    await writeFile(join(repoRoot, "agentproto.json"), JSON.stringify({ worktree: { setup } }))
    git(repoRoot, "add", ".")
    git(repoRoot, "commit", "-q", "-m", "hook")
    return repoRoot
  }

  it("fails a setup hook that stays silent past worktrees.provisionStallTimeoutMs, with phase and last output", { timeout: 30_000 }, async () => {
    const repoRoot = await repoWithHook("echo booting; sleep 60")
    const configPath = await makeConfig({ provisionStallTimeoutMs: 700 })
    const progress: WorktreeProvisionProgress[] = []
    const started = Date.now()
    await expect(
      makeWorktreeProvisioner(configPath)({
        cwd: repoRoot,
        slug: "stalled",
        base: "main",
        onProgress: p => progress.push(p),
      }),
    ).rejects.toThrow(/stalled in phase "setup": no output for .*\n[\s\S]*booting/)
    expect(Date.now() - started).toBeLessThan(15_000)
    expect(progress.at(-1)).toEqual({ kind: "done", outcome: "failed" })
    expect(provisionScheduler.snapshot()).toMatchObject({ running: 0, queued: 0 })
  })

  it("does not fail a slow hook that keeps printing well past the stall timeout, and streams its output", { timeout: 30_000 }, async () => {
    const repoRoot = await repoWithHook("for i in 1 2 3 4 5 6 7 8; do echo step $i; sleep 0.3; done")
    const configPath = await makeConfig({ provisionStallTimeoutMs: 1000 })
    const chunks: string[] = []
    const started = Date.now()
    const out = await makeWorktreeProvisioner(configPath)({
      cwd: repoRoot,
      slug: "chatty",
      base: "main",
      onOutput: t => chunks.push(t),
    })
    expect(out.isolated).toBe(true)
    expect(Date.now() - started).toBeGreaterThan(1500)
    expect(chunks.join("")).toContain("step 8")
  })

  it("a per-spawn stallTimeoutMs beats the env var and the config; 0 disables the bound", { timeout: 30_000 }, async () => {
    const repoRoot = await repoWithHook("sleep 1.5; echo done")
    const configPath = await makeConfig({ provisionStallTimeoutMs: 300 })
    process.env[PROVISION_STALL_TIMEOUT_ENV] = "300"
    const out = await makeWorktreeProvisioner(configPath)({
      cwd: repoRoot,
      slug: "no-bound",
      base: "main",
      stallTimeoutMs: 0,
    })
    expect(out.isolated).toBe(true)
  })

  it("enforces the hard cap on a hook that prints forever", { timeout: 30_000 }, async () => {
    const repoRoot = await repoWithHook("while true; do echo tick; sleep 0.1; done")
    const configPath = await makeConfig({})
    await expect(
      makeWorktreeProvisioner(configPath)({ cwd: repoRoot, slug: "capped", base: "main", maxMs: 900 }),
    ).rejects.toThrow(/timed out in phase "setup": exceeded the/)
  })
})
