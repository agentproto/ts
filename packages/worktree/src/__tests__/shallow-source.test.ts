import { describe, it, expect, afterEach } from "vitest"
import { mkdtemp, rm, writeFile, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { execFileSync } from "node:child_process"
import { execGit } from "../exec.js"
import { shallowSourceWarning } from "../shallow-source.js"

async function makeRepo(): Promise<string> {
  const repo = await realpath(await mkdtemp(join(tmpdir(), "wt-shallow-")))
  await execGit(repo, ["init", "-b", "main"])
  await execGit(repo, ["config", "user.email", "t@e.com"])
  await execGit(repo, ["config", "user.name", "T"])
  await writeFile(join(repo, "README.md"), "hello\n")
  await execGit(repo, ["add", "README.md"])
  await execGit(repo, ["commit", "-m", "init"])
  return repo
}

describe("shallowSourceWarning", () => {
  const cleanup: string[] = []
  afterEach(async () => {
    while (cleanup.length) await rm(cleanup.pop()!, { recursive: true, force: true })
  })

  it("returns a warning for a shallow source checkout", async () => {
    const source = await makeRepo()
    cleanup.push(source)
    const shallow = join(await mkdtemp(join(tmpdir(), "wt-shallow-clone-")), "clone")
    cleanup.push(shallow)
    execFileSync("git", ["clone", "--depth", "1", `file://${source}`, shallow], { stdio: "pipe" })

    const warning = await shallowSourceWarning(shallow)
    expect(warning).not.toBeNull()
    expect(warning).toContain("source checkout is shallow")
    expect(warning).toContain("fetch --unshallow")
    expect(warning).toContain(shallow)
  })

  it("returns null for a full checkout", async () => {
    const source = await makeRepo()
    cleanup.push(source)
    await expect(shallowSourceWarning(source)).resolves.toBeNull()
  })

  it("returns null for a non-repo path", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wt-shallow-norepo-"))
    cleanup.push(dir)
    await expect(shallowSourceWarning(dir)).resolves.toBeNull()
  })
})
