import { describe, it, expect, afterEach, vi } from "vitest"
import { mkdtemp, rm, writeFile, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, dirname } from "node:path"
import { execFileSync } from "node:child_process"

async function git(cwd: string, args: string[]) {
  execFileSync("git", args, { cwd, stdio: "pipe" })
}

async function makeRepo(): Promise<string> {
  const repo = await realpath(await mkdtemp(join(tmpdir(), "wt-cli-status-")))
  git(repo, ["init", "-b", "main"])
  git(repo, ["config", "user.email", "t@e.com"])
  git(repo, ["config", "user.name", "T"])
  await writeFile(join(repo, "README.md"), "hello\n")
  git(repo, ["add", "README.md"])
  git(repo, ["commit", "-m", "init"])
  return repo
}

describe("agentproto worktree ls --status", () => {
  const cleanup: string[] = []
  afterEach(async () => {
    vi.restoreAllMocks()
    while (cleanup.length) await rm(cleanup.pop()!, { recursive: true, force: true })
  })

  it("includes shallowSource in json output for a shallow source checkout", { timeout: 20000 }, async () => {
    const source = await makeRepo()
    cleanup.push(source)
    const shallowParent = await mkdtemp(join(tmpdir(), "wt-cli-shallow-"))
    cleanup.push(shallowParent)
    const shallow = join(shallowParent, "clone")
    execFileSync("git", ["clone", "--depth", "1", `file://${source}`, shallow], { stdio: "pipe" })

    const { runWorktree } = await import("../worktree.js")
    const chunks: string[] = []
    const err: string[] = []
    const outSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      chunks.push(String(chunk))
      return true
    }) as typeof process.stdout.write)
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      err.push(String(chunk))
      return true
    }) as typeof process.stderr.write)

    const code = await runWorktree(["ls", "--status", "--json", "--repo", shallow])
    outSpy.mockRestore()
    errSpy.mockRestore()

    expect(code).toBe(0)
    const json = JSON.parse(chunks.join(""))
    expect(Array.isArray(json)).toBe(true)
    expect(json[0].shallowSource).toBe(true)
  })
})
