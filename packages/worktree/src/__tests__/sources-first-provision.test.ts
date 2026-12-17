import { afterEach, describe, expect, it, vi } from "vitest"
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runTool } from "@agentproto/driver"
import { provisionWorktreeTool } from "../tools/index.js"
import { worktreeProvider } from "../provider/worktree-provider.js"
import { execGit } from "../exec.js"
import { runWithProvisionContext } from "../provision-scheduler.js"
import {
  settledWorktreePreparation,
  waitForWorktreePreparation,
  type WorktreePreparation,
  type WorktreePreparationState,
} from "../sources-first.js"

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  )

describe("worktree.provision background preparation", () => {
  const cleanup: string[] = []

  afterEach(async () => {
    vi.restoreAllMocks()
    while (cleanup.length) await rm(cleanup.pop()!, { recursive: true, force: true })
  })

  async function makeRepo(): Promise<{ repoRoot: string; scratch: string }> {
    const repoRoot = await mkdtemp(join(tmpdir(), "wt-sf-repo-"))
    const scratch = await mkdtemp(join(tmpdir(), "wt-sf-scratch-"))
    cleanup.push(repoRoot, scratch)
    await execGit(repoRoot, ["init", "-b", "main"])
    await execGit(repoRoot, ["config", "user.email", "test@example.com"])
    await execGit(repoRoot, ["config", "user.name", "Test"])
    await writeFile(join(repoRoot, "README.md"), "hello\n")
    return { repoRoot, scratch }
  }

  async function provision(
    repoRoot: string,
    scratch: string,
    slug: string,
    ctx: Parameters<typeof runWithProvisionContext>[0],
    input: Record<string, unknown> = {},
  ) {
    return runWithProvisionContext(ctx, () =>
      runTool({
        tool: provisionWorktreeTool,
        candidates: [worktreeProvider],
        input: { repoRoot, base: "main", slug, dir: join(scratch, slug), ...input },
      }),
    )
  }

  it("reports an ignored sourcesFirst through onOutput and falls back to background preparation", async () => {
    const { repoRoot, scratch } = await makeRepo()
    await writeFile(join(repoRoot, "agentproto.json"), JSON.stringify({ worktree: { setup: "echo hook" } }))
    await mkdir(join(repoRoot, ".agentproto"))
    await writeFile(
      join(repoRoot, ".agentproto", "worktree.json"),
      JSON.stringify({ sourcesFirst: { adapters: ["mock"], sourcesCmd: "true", depsCmd: "true", typescriptCmd: "true" } }),
    )
    await execGit(repoRoot, ["add", "agentproto.json"])
    await execGit(repoRoot, ["commit", "-m", "init"])
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const out: string[] = []
    const onSourcesReady = vi.fn<(preparation: WorktreePreparation) => void>()

    await provision(repoRoot, scratch, "sf", {
      adapter: "mock",
      onSourcesReady,
      onOutput: text => out.push(text),
    })

    const notice = "sourcesFirst ignored: the repo commits worktree.setup hooks and sourcesFirst.replaceSetup is not set"
    expect(out.join("")).toContain(notice)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(notice))
    expect(onSourcesReady).toHaveBeenCalledTimes(1)
    expect(onSourcesReady.mock.calls[0]![0].state).toMatchObject({
      sources: "ready",
      deps: "queued",
      typescript: "queued",
    })
  })

  it("keeps sources ready when depsCmd fails and exposes an actionable deps failure", async () => {
    const { repoRoot, scratch } = await makeRepo()
    await execGit(repoRoot, ["add", "README.md"])
    await execGit(repoRoot, ["commit", "-m", "init"])
    let preparation!: WorktreePreparation
    const onSourcesReady = vi.fn((value: WorktreePreparation) => { preparation = value })

    const provisioned = await provision(repoRoot, scratch, "deps-fail", { onSourcesReady }, {
      depsCmd: `node -e "process.stderr.write('boom'); process.exit(3)"`,
    })
    expect(provisioned.branch).toBe("wt/deps-fail")
    expect(preparation.state).toMatchObject({ sources: "ready", deps: "queued" })
    const states: WorktreePreparationState[] = []
    preparation.start(new AbortController().signal, state => states.push({ ...state }))
    await vi.waitFor(() => expect(preparation.state.deps).toBe("failed"), { timeout: 10_000 })
    await settledWorktreePreparation(provisioned.cwd)

    expect(preparation.state).toMatchObject({
      sources: "ready",
      deps: "failed",
      typescript: "failed",
    })
    expect(preparation.state.message).toContain("pousse ta branche et lis la CI")
    expect(preparation.state.message).toContain("boom")
    expect(states).toContainEqual(expect.objectContaining({ sources: "ready", deps: "running" }))
    await expect(waitForWorktreePreparation(provisioned.cwd, "deps", 2_000)).rejects.toThrow(
      /pousse ta branche et lis la CI/,
    )
  })

  it("marks deps ready before worktree.setup hooks finish", async () => {
    const { repoRoot, scratch } = await makeRepo()
    await writeFile(
      join(repoRoot, "agentproto.json"),
      JSON.stringify({
        worktree: {
          setup: "touch hook-started; while [ ! -f release ]; do sleep 0.02; done; touch hook-done",
        },
      }),
    )
    await execGit(repoRoot, ["add", "."])
    await execGit(repoRoot, ["commit", "-m", "slow setup hook"])
    let preparation!: WorktreePreparation
    const onSourcesReady = vi.fn((value: WorktreePreparation) => { preparation = value })

    const provisioned = await provision(repoRoot, scratch, "deps-before-setup", { onSourcesReady }, {
      depsCmd: "touch deps-ran",
    })
    preparation.start(new AbortController().signal, () => {})
    await waitForWorktreePreparation(provisioned.cwd, "deps", 10_000)
    expect(await exists(join(provisioned.cwd, "deps-ran"))).toBe(true)
    await vi.waitFor(async () => {
      expect(await exists(join(provisioned.cwd, "hook-started"))).toBe(true)
    }, { timeout: 10_000 })
    expect(await exists(join(provisioned.cwd, "hook-done"))).toBe(false)
    expect(preparation.state).toMatchObject({ sources: "ready", deps: "ready", typescript: "queued" })

    await writeFile(join(provisioned.cwd, "release"), "")
    await settledWorktreePreparation(provisioned.cwd)
    expect(await exists(join(provisioned.cwd, "hook-done"))).toBe(true)
    expect(preparation.state).toMatchObject({ sources: "ready", deps: "ready", typescript: "ready" })
  })

  it("attributes a setup hook failure to setup, not to dependency installation", async () => {
    const { repoRoot, scratch } = await makeRepo()
    await writeFile(
      join(repoRoot, "agentproto.json"),
      JSON.stringify({ worktree: { setup: `node -e "process.stderr.write('hook broke'); process.exit(4)"` } }),
    )
    await execGit(repoRoot, ["add", "."])
    await execGit(repoRoot, ["commit", "-m", "failing setup hook"])
    let preparation!: WorktreePreparation
    const onSourcesReady = vi.fn((value: WorktreePreparation) => { preparation = value })

    const provisioned = await provision(repoRoot, scratch, "setup-fail", { onSourcesReady }, {
      depsCmd: "touch deps-ran",
    })
    preparation.start(new AbortController().signal, () => {})
    await settledWorktreePreparation(provisioned.cwd)
    expect(await exists(join(provisioned.cwd, "deps-ran"))).toBe(true)
    expect(preparation.state).toMatchObject({ sources: "ready", deps: "ready", typescript: "failed" })
    expect(preparation.state.message).toContain("hooks worktree.setup")
    expect(preparation.state.message).toContain("hook broke")
    expect(preparation.state.message).not.toContain("installation des dépendances")
    await expect(waitForWorktreePreparation(provisioned.cwd, "typescript", 2_000)).rejects.toThrow(
      /hooks worktree\.setup/,
    )
  })

  it("attributes a copyGlobs failure to copy, not to dependency installation", async () => {
    const { repoRoot, scratch } = await makeRepo()
    await writeFile(join(repoRoot, "copied.txt"), "secret\n")
    await execGit(repoRoot, ["add", "README.md"])
    await execGit(repoRoot, ["commit", "-m", "init"])
    let preparation!: WorktreePreparation
    const onSourcesReady = vi.fn((value: WorktreePreparation) => { preparation = value })

    await provision(repoRoot, scratch, "copy-fail", { onSourcesReady }, {
      depsCmd: "rm -rf copied.txt && mkdir -p copied.txt",
      copyGlobs: ["copied.txt"],
    })
    preparation.start(new AbortController().signal, () => {})
    await vi.waitFor(() => expect(preparation.state.deps).toBe("failed"), { timeout: 10_000 })
    await settledWorktreePreparation(join(scratch, "copy-fail"))
    expect(preparation.state.message).toContain("copie des entrées copyGlobs")
    expect(preparation.state.message).not.toContain("installation des dépendances")
  })

  it("returns sources ready before a worktree.setup-only background hook runs", async () => {
    const { repoRoot, scratch } = await makeRepo()
    await writeFile(
      join(repoRoot, "agentproto.json"),
      JSON.stringify({ worktree: { setup: `node -e "require('node:fs').writeFileSync('hook-ran', 'yes')"` } }),
    )
    await execGit(repoRoot, ["add", "."])
    await execGit(repoRoot, ["commit", "-m", "setup hook"])
    let preparation!: WorktreePreparation
    const onSourcesReady = vi.fn((value: WorktreePreparation) => { preparation = value })

    const provisioned = await provision(repoRoot, scratch, "setup-only", { onSourcesReady })
    expect(await exists(join(provisioned.cwd, "hook-ran"))).toBe(false)
    expect(preparation.state).toMatchObject({ sources: "ready", deps: "queued" })

    preparation.start(new AbortController().signal, () => {})
    await waitForWorktreePreparation(provisioned.cwd, "deps", 10_000)
    await settledWorktreePreparation(provisioned.cwd)
    expect(await readFile(join(provisioned.cwd, "hook-ran"), "utf8")).toBe("yes")
    expect(preparation.state).toMatchObject({
      sources: "ready",
      deps: "ready",
      typescript: "ready",
    })
  })
})
