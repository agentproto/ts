import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { execGit } from "../exec.js"
import { DEFAULT_PROVISION_LIMITS, provisionScheduler } from "../provision-scheduler.js"
import { prepareSourcesFirst, settledWorktreePreparation, waitForWorktreePreparation } from "../sources-first.js"

describe("sources-first preparation", () => {
  let cwd: string

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "worktree-preparation-"))
    await execGit(cwd, ["init"])
  })

  afterEach(async () => {
    await rm(cwd, { force: true, recursive: true })
  })

  const recipe = {
    adapters: ["mock"],
    sourcesCmd: "touch sources",
    depsCmd: "echo installed >> installs",
    typescriptCmd: "touch typescript",
  }

  it("makes sources available before starting and shares work between waiters", async () => {
    const preparation = await prepareSourcesFirst(recipe, { cwd, repoRoot: cwd }, {})
    await expect(readFile(join(cwd, "sources"))).resolves.toBeDefined()
    await expect(readFile(join(cwd, "installs"))).rejects.toMatchObject({ code: "ENOENT" })
    preparation.start(new AbortController().signal, () => {})
    await Promise.all([
      waitForWorktreePreparation(cwd, "deps"),
      waitForWorktreePreparation(cwd, "typescript"),
    ])
    await expect(readFile(join(cwd, "installs"), "utf8")).resolves.toBe("installed\n")
    await expect(readFile(join(cwd, "typescript"))).resolves.toBeDefined()
  })

  it("bounds a queued wait and reports failure when the state file cannot be updated", async () => {
    const preparation = await prepareSourcesFirst(recipe, { cwd, repoRoot: cwd }, {})
    await expect(waitForWorktreePreparation(cwd, "deps", 50)).rejects.toThrow("Check the session")
    await mkdir(join(cwd, ".git", "agentproto-preparation.json.tmp"))
    const report = vi.fn()
    preparation.start(new AbortController().signal, report)
    await vi.waitFor(() => {
      expect(report).toHaveBeenLastCalledWith(expect.objectContaining({
        deps: "failed",
        typescript: "failed",
      }))
    })
    await expect(waitForWorktreePreparation(cwd, "deps", 50)).rejects.toThrow("Timed out")
    await expect(readFile(join(cwd, "installs"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("settles once a cancelled preparation has stopped", async () => {
    const preparation = await prepareSourcesFirst(recipe, { cwd, repoRoot: cwd }, {})
    const controller = new AbortController()
    preparation.start(controller.signal, () => {})
    controller.abort()
    await expect(settledWorktreePreparation(cwd)).resolves.toBeUndefined()
    expect(preparation.state.deps).not.toBe("running")
    await expect(settledWorktreePreparation(join(cwd, "elsewhere"))).resolves.toBeUndefined()
  })

  it("explains a wait in a worktree without recorded preparation", async () => {
    await expect(waitForWorktreePreparation(cwd, "deps", 50)).rejects.toThrow("No worktree preparation is recorded")
  })

  it("keeps sources ready and gives an actionable message when depsCmd fails", async () => {
    const preparation = await prepareSourcesFirst({
      ...recipe,
      depsCmd: `node -e "process.stderr.write('install broke'); process.exit(2)"`,
    }, { cwd, repoRoot: cwd }, {})
    preparation.start(new AbortController().signal, () => {})
    await settledWorktreePreparation(cwd)
    expect(preparation.state).toMatchObject({ sources: "ready", deps: "failed" })
    expect(preparation.state.message).toContain("pousse ta branche et lis la CI")
    expect(preparation.state.message).toContain("deps: command exited with 2")
  })

  it("expires the preparation budget while queued and never starts dependencies", async () => {
    const preparation = await prepareSourcesFirst(recipe, { cwd, repoRoot: cwd }, { maxMs: 1000 })
    provisionScheduler.configure({ ...DEFAULT_PROVISION_LIMITS, concurrency: 1 })
    const occupied = await provisionScheduler.acquire({ repoKey: cwd })
    try {
      preparation.start(new AbortController().signal, () => {})
      await expect(waitForWorktreePreparation(cwd, "deps", 3000)).rejects.toThrow(
        /phase "deps".*provisioning cap/,
      )
      expect(provisionScheduler.snapshot().queued).toBe(0)
      await expect(readFile(join(cwd, "installs"))).rejects.toMatchObject({ code: "ENOENT" })
    } finally {
      occupied.release()
      provisionScheduler.configure(DEFAULT_PROVISION_LIMITS)
    }
  })

  it("stays queued past stallTimeoutMs instead of failing when maxMs is larger", async () => {
    const preparation = await prepareSourcesFirst(
      { ...recipe, sourcesCmd: "true" },
      { cwd, repoRoot: cwd },
      { stallTimeoutMs: 2_000, maxMs: 20_000 },
    )
    provisionScheduler.configure({ ...DEFAULT_PROVISION_LIMITS, concurrency: 1 })
    const occupied = await provisionScheduler.acquire({ repoKey: cwd })
    try {
      preparation.start(new AbortController().signal, () => {})
      await new Promise(resolve => setTimeout(resolve, 2_400))
      expect(preparation.state).toMatchObject({
        sources: "ready",
        deps: "queued",
        typescript: "queued",
      })
      expect(preparation.state.message).toBeUndefined()
      expect(provisionScheduler.snapshot()).toMatchObject({ running: 1, queued: 1 })
      occupied.release()
      await Promise.all([
        waitForWorktreePreparation(cwd, "deps", 5_000),
        waitForWorktreePreparation(cwd, "typescript", 5_000),
      ])
      expect(preparation.state).toMatchObject({ deps: "ready", typescript: "ready" })
      await expect(readFile(join(cwd, "installs"), "utf8")).resolves.toBe("installed\n")
      await expect(readFile(join(cwd, "typescript"))).resolves.toBeDefined()
    } finally {
      occupied.release()
      provisionScheduler.configure(DEFAULT_PROVISION_LIMITS)
    }
  }, 15_000)

  it.each([false, true])("preserves edits on denial or cancellation (abort=%s)", async abort => {
    const preparation = await prepareSourcesFirst({
      ...recipe,
      depsCmd: `printf '%s\\n' '{"outcome":"denied"}' >> "$AGENTPROTO_WORKTREE_ADMISSION_RESULT"`,
    }, { cwd, repoRoot: cwd }, {})
    await writeFile(join(cwd, "sources"), "edited")
    const controller = new AbortController()
    if (abort) controller.abort()
    preparation.start(controller.signal, () => {})
    await expect(waitForWorktreePreparation(cwd, "typescript")).rejects.toThrow()
    expect(preparation.state.typescript).toBe(abort ? "cancelled" : "failed")
    await expect(readFile(join(cwd, "typescript"))).rejects.toMatchObject({ code: "ENOENT" })
    await expect(readFile(join(cwd, "sources"), "utf8")).resolves.toBe("edited")
  })
})
