import { afterEach, describe, expect, it, vi } from "vitest"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runTool } from "@agentproto/driver"
import { provisionWorktreeTool } from "../tools/index.js"
import { worktreeProvider } from "../provider/worktree-provider.js"
import { execGit } from "../exec.js"
import { runWithProvisionContext } from "../provision-scheduler.js"

describe("worktree.provision with an opted-in sourcesFirst", () => {
  const cleanup: string[] = []

  afterEach(async () => {
    vi.restoreAllMocks()
    while (cleanup.length) await rm(cleanup.pop()!, { recursive: true, force: true })
  })

  it("reports an ignored sourcesFirst through onOutput when the repo commits setup hooks", async () => {
    const repoRoot = await mkdtemp(join(tmpdir(), "wt-sf-repo-"))
    const scratch = await mkdtemp(join(tmpdir(), "wt-sf-scratch-"))
    cleanup.push(repoRoot, scratch)
    await execGit(repoRoot, ["init", "-b", "main"])
    await execGit(repoRoot, ["config", "user.email", "test@example.com"])
    await execGit(repoRoot, ["config", "user.name", "Test"])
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
    const onSourcesReady = vi.fn()

    await runWithProvisionContext(
      { adapter: "mock", onSourcesReady, onOutput: text => out.push(text) },
      () =>
        runTool({
          tool: provisionWorktreeTool,
          candidates: [worktreeProvider],
          input: { repoRoot, base: "main", slug: "sf", dir: join(scratch, "sf") },
        }),
    )

    const notice = "sourcesFirst ignored: the repo commits worktree.setup hooks and sourcesFirst.replaceSetup is not set"
    expect(out.join("")).toContain(notice)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(notice))
    expect(onSourcesReady).not.toHaveBeenCalled()
  })
})
