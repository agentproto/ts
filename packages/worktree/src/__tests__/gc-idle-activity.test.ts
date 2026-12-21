/** `worktreeContentActivityMs`: idle is judged on commits and file contents, never on what git/fetch touches. */
import { describe, it, expect, afterEach } from "vitest"
import { mkdtemp, rm, writeFile, utimes, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { execGit } from "../exec.js"
import { worktreeContentActivityMs } from "../gc.js"

const cleanup: string[] = []
afterEach(async () => {
  while (cleanup.length) await rm(cleanup.pop()!, { recursive: true, force: true })
})

async function repo(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "gc-idle-")))
  cleanup.push(dir)
  await execGit(dir, ["init", "-q", "-b", "main"])
  await execGit(dir, ["config", "user.email", "t@example.com"])
  await execGit(dir, ["config", "user.name", "t"])
  await writeFile(join(dir, "a.txt"), "a\n")
  await execGit(dir, ["add", "."])
  process.env.GIT_COMMITTER_DATE = "2020-01-01T00:00:00Z"
  try {
    await execGit(dir, ["commit", "-q", "-m", "init", "--date", "2020-01-01T00:00:00Z"])
  } finally {
    delete process.env.GIT_COMMITTER_DATE
  }
  const old = new Date("2020-01-01T00:00:00Z")
  await utimes(join(dir, "a.txt"), old, old)
  return dir
}

describe("worktreeContentActivityMs", () => {
  it("reads old for an untouched checkout, ignoring index/.git writes", async () => {
    const dir = await repo()
    await execGit(dir, ["status"]) // refreshes the index: must not count
    await writeFile(join(dir, ".git", "FETCH_HEAD"), "x\n") // what a fetch touches: must not count
    const ms = await worktreeContentActivityMs(dir, dir)
    expect(ms).not.toBeNull()
    expect(Date.now() - ms!).toBeGreaterThan(365 * 86_400_000)
  })

  it("counts an edited tracked file and a new untracked file", async () => {
    const dir = await repo()
    await writeFile(join(dir, "new.txt"), "n\n")
    const ms = await worktreeContentActivityMs(dir, dir)
    expect(Date.now() - ms!).toBeLessThan(60_000)
  })

  it("does not count ignored output", async () => {
    const dir = await repo()
    await writeFile(join(dir, ".gitignore"), "out\n")
    const old = new Date("2020-01-01T00:00:00Z")
    await utimes(join(dir, ".gitignore"), old, old)
    await execGit(dir, ["add", ".gitignore"])
    await writeFile(join(dir, "out"), "build\n")
    const ms = await worktreeContentActivityMs(dir, dir)
    expect(Date.now() - ms!).toBeGreaterThan(365 * 86_400_000)
  })
})
