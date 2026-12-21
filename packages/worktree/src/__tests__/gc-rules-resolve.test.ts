import { describe, it, expect, afterEach } from "vitest"
import { mkdtemp, rm, writeFile, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { execGit } from "../exec.js"
import { resolveRepoGcRules } from "../gc-rules-resolve.js"
import { DEFAULT_GC_IGNORED_ARTIFACTS } from "../ignored-artifacts.js"

const cleanup: string[] = []
afterEach(async () => {
  while (cleanup.length) await rm(cleanup.pop()!, { recursive: true, force: true })
})

async function temp(): Promise<string> {
  const d = await realpath(await mkdtemp(join(tmpdir(), "gc-resolve-")))
  cleanup.push(d)
  return d
}

async function repoWith(config: string | null): Promise<string> {
  const dir = await temp()
  await execGit(dir, ["init", "-q", "-b", "main"])
  await execGit(dir, ["config", "user.email", "t@example.com"])
  await execGit(dir, ["config", "user.name", "t"])
  await writeFile(join(dir, "README.md"), "x\n")
  if (config !== null) await writeFile(join(dir, "agentproto.json"), config)
  await execGit(dir, ["add", "."])
  await execGit(dir, ["commit", "-q", "-m", "init"])
  return dir
}

describe("resolveRepoGcRules", () => {
  it("merges defaults → global → workspace (committed base ref)", async () => {
    const home = await temp()
    await writeFile(join(home, "gc-rules.json"), JSON.stringify({ ignoredArtifacts: ["g"], minIdleHours: 24 }))
    const repo = await repoWith(JSON.stringify({ worktree: { gc: { ignoredArtifacts: ["w"], minIdleHours: 48 } } }))
    const r = await resolveRepoGcRules(repo, "main", { home })
    expect(r.ignoredArtifacts).toEqual([...DEFAULT_GC_IGNORED_ARTIFACTS, "g", "w"])
    expect(r.minIdleHours).toBe(48)
  })

  it("an absent layer is skipped (no global file, no agentproto.json, unknown ref)", async () => {
    const home = await temp()
    const repo = await repoWith(null)
    expect((await resolveRepoGcRules(repo, "main", { home })).ignoredArtifacts).toEqual([...DEFAULT_GC_IGNORED_ARTIFACTS])
    expect((await resolveRepoGcRules(repo, "origin/nope", { home })).ignoredArtifacts).toEqual([...DEFAULT_GC_IGNORED_ARTIFACTS])
  })

  it("an invalid layer fails closed instead of falling back to weaker rules", async () => {
    const home = await temp()
    await writeFile(join(home, "gc-rules.json"), "{ not json")
    const repo = await repoWith(null)
    await expect(resolveRepoGcRules(repo, "main", { home })).rejects.toThrow()
    const home2 = await temp()
    const bad = await repoWith(JSON.stringify({ worktree: { gc: { minIdleHours: "48" } } }))
    await expect(resolveRepoGcRules(bad, "main", { home: home2 })).rejects.toThrow(/validation/)
  })
})
