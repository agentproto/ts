import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { execGit } from "../exec.js"
import { prepareSourcesFirst, waitForWorktreePreparation } from "../sources-first.js"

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
