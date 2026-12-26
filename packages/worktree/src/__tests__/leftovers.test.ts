/**
 * `resolveLeftovers`: every refusal below protects work or a secret nobody is
 * watching. Real disposable git repos with a real bare `origin`; only the
 * forge and `gh` are doubles.
 */
import { describe, it, expect, afterEach, vi } from "vitest"
import { chmod, mkdir, mkdtemp, rm, writeFile, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { execGit } from "../exec.js"
import { setGhExecutor } from "../gh-exec.js"
import { InMemoryVerdictMemoStore } from "../status.js"
import { InMemoryBranchVerdictStore, type BranchVerdictRecord } from "../branch-gc.js"
import { resolveLeftovers, type LeftoverRequest, type ResolveLeftoversOptions } from "../leftovers.js"
import { secretDiffFinding, secretPathFinding, secretTextFinding } from "../secret-scan.js"
import type { ForgeClient, ForgePullRequestRef } from "../forge.js"

vi.setConfig({ testTimeout: 60_000 })

const cleanupPaths: string[] = []
afterEach(async () => {
  setGhExecutor(undefined)
  while (cleanupPaths.length > 0) await rm(cleanupPaths.pop() as string, { recursive: true, force: true }).catch(() => {})
})

const HOUR = 3_600_000
const out = async (cwd: string, ...args: string[]): Promise<string> => (await execGit(cwd, args)).stdout.trim()
// Assembled so no scanner reads this file as a leak.
const FAKE_TOKEN = "gh" + "p_" + "a1B2".repeat(9)

class FakeForge implements ForgeClient {
  constructor(private readonly prs: ForgePullRequestRef[] = []) {}
  async pullRequestsForBranch(): Promise<ForgePullRequestRef[]> {
    return this.prs
  }
  async pullRequestsForCommit(): Promise<ForgePullRequestRef[]> {
    return this.prs
  }
  async ensurePullHeadFetched(): Promise<void> {}
}

interface Gh {
  calls: string[][]
  visibility: string
  prs: { url: string; state: string }[]
}

function fakeGh(): Gh {
  const gh: Gh = { calls: [], visibility: "PRIVATE", prs: [] }
  setGhExecutor(async (args) => {
    gh.calls.push([...args])
    const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" }) as Awaited<ReturnType<typeof execGit>>
    if (args[0] === "repo") return ok(gh.visibility)
    if (args[1] === "list") return ok(JSON.stringify(gh.prs))
    if (args[1] === "create") return ok("https://forge.test/pull/1\n")
    throw new Error(`unexpected gh ${args.join(" ")}`)
  })
  return gh
}

async function setup(opts: { detached?: boolean; nowOffsetMs?: number } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "wt-leftovers-")))
  cleanupPaths.push(root)
  const origin = join(root, "origin.git")
  const repo = join(root, "repo")
  const wt = join(root, "wt")
  await execGit(root, ["init", "-q", "--bare", "-b", "main", origin])
  await execGit(root, ["init", "-q", "-b", "main", repo])
  await execGit(repo, ["config", "user.email", "t@e.com"])
  await execGit(repo, ["config", "user.name", "T"])
  await writeFile(join(repo, "README.md"), "hello\n")
  await writeFile(join(repo, ".gitignore"), "*.secret-data\n")
  await execGit(repo, ["add", "."])
  await execGit(repo, ["commit", "-q", "-m", "init"])
  await execGit(repo, ["remote", "add", "origin", origin])
  await execGit(repo, ["push", "-q", "-u", "origin", "main"])
  await execGit(repo, ["worktree", "add", "-q", ...(opts.detached ? ["--detach", wt] : ["-b", "feat", wt])])
  await writeFile(join(wt, "work.txt"), "work\n")
  await execGit(wt, ["add", "."])
  await execGit(wt, ["commit", "-q", "-m", "work"])
  const tip = await out(wt, "rev-parse", "HEAD")
  const verdicts = new InMemoryBranchVerdictStore()
  const options: ResolveLeftoversOptions = {
    repoRoot: repo,
    repoName: "test-repo",
    forge: new FakeForge(),
    memo: new InMemoryVerdictMemoStore(),
    defaultBranchRef: "origin/main",
    sessionsPath: join(root, "no-sessions.json"),
    // Three days later: the fixtures are old enough without touching mtimes.
    nowMs: Date.now() + (opts.nowOffsetMs ?? 72 * HOUR),
    verdicts,
  }
  const judge = (sha: string, verdict: BranchVerdictRecord["triage"]["verdict"] = "salvage") =>
    verdicts.set({
      name: "feat",
      sha,
      triage: { verdict, confidence: 0.9, reason: "real work" },
      reviewer: "r",
      repo: "test-repo",
      recordedAt: "2026-11-01T00:00:00.000Z",
    } as BranchVerdictRecord)
  const park = (over: Partial<ResolveLeftoversOptions> = {}, sha = tip) =>
    resolveLeftovers([{ action: "park", path: wt, sha }], { ...options, ...over }).then((r) => r[0]!)
  const publish = (over: Partial<Extract<LeftoverRequest, { action: "publish" }>> = {}, opt: Partial<ResolveLeftoversOptions> = {}) =>
    resolveLeftovers([{ action: "publish", branch: "feat", sha: tip, path: wt, title: "feat: work", ...over }], { ...options, ...opt }).then((r) => r[0]!)
  const listed = async () => (await out(repo, "worktree", "list", "--porcelain")).includes(wt)
  const remoteTip = async () => (await out(repo, "ls-remote", origin, "refs/heads/feat")).split(/\s/)[0]
  return { root, origin, repo, wt, tip, options, judge, park, publish, listed, remoteTip }
}

/** Nothing moved: same tip, same uncommitted changes, still not staged. */
async function untouched(wt: string, tip: string): Promise<void> {
  expect(await out(wt, "rev-parse", "HEAD")).toBe(tip)
  expect(await out(wt, "diff", "--cached", "--name-only")).toBe("")
}

describe("park", () => {
  it("commits the uncommitted work locally, dated at its last change", async () => {
    const s = await setup()
    await writeFile(join(s.wt, "work.txt"), "work, continued\n")
    await writeFile(join(s.wt, "new file.txt"), "new\n")
    const r = await s.park()
    expect(r).toMatchObject({ result: "parked", branch: "feat" })
    expect(r.sha).not.toBe(s.tip)
    expect(await out(s.wt, "status", "--porcelain")).toBe("")
    expect(await out(s.wt, "show", "--format=", "--name-only", "HEAD")).toContain("new file.txt")
    const at = Number(await out(s.wt, "log", "-1", "--format=%ct")) * 1000
    expect(at).toBeLessThanOrEqual(Date.now())
    expect(await s.remoteTip()).toBeFalsy()
  })

  it("gives a detached worktree a branch, so its commits can be reviewed", async () => {
    const s = await setup({ detached: true })
    const r = await s.park()
    expect(r).toMatchObject({ result: "parked", branch: `leftover/wt-${s.tip.slice(0, 7)}`, sha: s.tip })
    expect(await out(s.repo, "rev-parse", `refs/heads/${r.branch}`)).toBe(s.tip)
  })

  it("puts everything back when the commit fails", async () => {
    const s = await setup({ detached: true })
    await writeFile(join(s.wt, "work.txt"), "changed\n")
    await execGit(s.repo, ["config", "user.name", ""])
    await execGit(s.repo, ["config", "user.email", ""])
    await execGit(s.repo, ["config", "user.useConfigOnly", "true"])
    expect(await s.park()).toMatchObject({ result: "needs-human", reason: expect.stringMatching(/commit failed/) })
    await untouched(s.wt, s.tip)
    expect(await out(s.wt, "branch", "--show-current")).toBe("")
    expect(await out(s.repo, "branch", "--list", "leftover/*")).toBe("")
    expect(await out(s.wt, "diff", "--name-only")).toBe("work.txt")
  })

  it("does not park a lockfile that changed on its own", async () => {
    const s = await setup()
    await writeFile(join(s.wt, "pnpm-lock.yaml"), "churn\n")
    expect(await s.park()).toMatchObject({ result: "skipped", reason: "nothing left to commit" })
    await writeFile(join(s.wt, "package.json"), "{}\n")
    expect((await s.park()).result).toBe("parked")
    expect(await out(s.wt, "show", "--format=", "--name-only", "HEAD")).toContain("pnpm-lock.yaml")
  })

  it("a dry run names the branch it would create", async () => {
    const s = await setup({ detached: true })
    expect(await s.park({ dryRun: true })).toMatchObject({ result: "would-park", branch: `leftover/wt-${s.tip.slice(0, 7)}` })
    expect(await out(s.repo, "branch", "--list", "leftover/*")).toBe("")
  })

  it("never commits on the default branch", async () => {
    const s = await setup()
    await execGit(s.repo, ["checkout", "-q", "--detach"])
    await execGit(s.wt, ["checkout", "-q", "main"])
    const main = await out(s.repo, "rev-parse", "main")
    await writeFile(join(s.wt, "README.md"), "changed\n")
    const r = await s.park({}, main)
    expect(r).toMatchObject({ result: "parked", branch: `leftover/wt-${main.slice(0, 7)}` })
    expect(await out(s.repo, "rev-parse", "main")).toBe(main)
  })

  it.each([
    ["an env file", ".env.local", "A=b\n"],
    ["a token in a file", "notes.txt", `token ${FAKE_TOKEN}\n`],
    ["a private key", "k.txt", "-----BEGIN OPENSSH " + "PRIVATE KEY-----\n"],
  ])("never commits %s", async (_label, name, content) => {
    const s = await setup()
    await writeFile(join(s.wt, name), content)
    const r = await s.park()
    expect(r.result).toBe("needs-human")
    expect(r.reason).toMatch(/possible secret/)
    expect(r.reason).not.toContain(FAKE_TOKEN)
    await untouched(s.wt, s.tip)
  })

  it("never commits a secret added to a tracked file", async () => {
    const s = await setup()
    await writeFile(join(s.wt, "work.txt"), `work\n${FAKE_TOKEN}\n`)
    expect(await s.park()).toMatchObject({ result: "needs-human", reason: expect.stringMatching(/possible secret.*work\.txt/) })
    await untouched(s.wt, s.tip)
  })

  it("leaves a detached worktree detached when it is refused", async () => {
    const s = await setup({ detached: true })
    await writeFile(join(s.wt, ".env"), "A=b\n")
    expect((await s.park()).result).toBe("needs-human")
    expect(await out(s.wt, "branch", "--show-current")).toBe("")
    expect(await out(s.repo, "branch", "--list", "leftover/*")).toBe("")
  })

  it("does not touch a worktree used by a live session", async () => {
    const s = await setup()
    await writeFile(join(s.wt, "work.txt"), "in progress\n")
    expect((await s.park({ protectedPaths: [join(s.wt, "sub")] })).result).toBe("skipped")
    expect((await s.park({ liveSessionCwds: [s.wt] })).result).toBe("skipped")
    await untouched(s.wt, s.tip)
  })

  it("does not touch a worktree changed within the idle window (48 h when no session is known)", async () => {
    const s = await setup({ nowOffsetMs: 47 * HOUR })
    await writeFile(join(s.wt, "work.txt"), "recent\n")
    expect(await s.park()).toMatchObject({ result: "skipped", reason: expect.stringMatching(/waits 48 h/) })
    await untouched(s.wt, s.tip)
  })

  describe("waits according to how the last agent session ended", () => {
    const at = (hoursFromNow: number) => new Date(Date.now() + hoursFromNow * HOUR).toISOString()
    /** Uncommitted work, sessions in the registry, `quietHours` after now. */
    const parkAfter = async (quietHours: number, rows: Record<string, unknown>[], over: Partial<ResolveLeftoversOptions> = {}) => {
      const s = await setup({ nowOffsetMs: quietHours * HOUR })
      await writeFile(join(s.wt, "work.txt"), "left\n")
      const sessionsPath = join(s.root, "sessions.json")
      const sessions = rows.map((r) => ({ id: "s1", kind: "agent-cli", status: "killed", startedAt: at(-5), endedAt: at(0), cwd: s.wt, ...r }))
      await writeFile(sessionsPath, JSON.stringify({ sessions }))
      const r = await s.park({ sessionsPath, ...over })
      if (r.result !== "parked") await untouched(s.wt, s.tip)
      return r
    }
    const parent = (status: string) => ({ id: "p1", status, cwd: "/elsewhere" })

    it.each([
      ["marked completed", 1, [{ endedReason: "operator-completed" }]],
      ["stopped, no parent", 6, [{ endedReason: "operator-stopped" }]],
      ["stopped, parent closed", 6, [{ endedReason: "operator-stopped", parentSessionId: "p1" }, parent("killed")]],
      ["stopped, parent open", 24, [{ endedReason: "operator-stopped", parentSessionId: "p1" }, parent("running")]],
      ["stopped, parent unknown", 24, [{ endedReason: "operator-stopped", parentSessionId: "gone" }]],
      ["completed but cut mid-turn", 24, [{ endedReason: "operator-completed", killedMidTurn: true }]],
      ["daemon restart", 24, [{ endedReason: "daemon-restart" }]],
      ["a reason this build does not know", 24, [{ endedReason: "new-reason" }]],
      ["only a command ran there", 48, [{ kind: "command", endedReason: "operator-completed" }]],
    ])("%s: %i h", async (_name, hours, rows) => {
      expect(await parkAfter(hours - 0.5, rows)).toMatchObject({ result: "skipped", reason: expect.stringContaining(`waits ${hours} h`) })
      expect(await parkAfter(hours + 0.5, rows)).toMatchObject({ result: "parked" })
    })

    it("follows the session that ended last, and counts from its end", async () => {
      const rows = [
        { id: "old", endedReason: "daemon-restart", endedAt: at(-3) },
        { id: "new", endedReason: "operator-completed", endedAt: at(2) },
      ]
      expect(await parkAfter(2.5, rows)).toMatchObject({ result: "skipped", reason: expect.stringContaining("waits 1 h") })
      expect(await parkAfter(3.5, rows)).toMatchObject({ result: "parked" })
    })

    it("lets the gc rules' own window win", async () => {
      expect(await parkAfter(9, [{ endedReason: "operator-completed" }], { minIdleHours: 10 })).toMatchObject({ result: "skipped", reason: expect.stringContaining("waits 10 h") })
    })

    it("still sees a live session whose other fields are malformed", async () => {
      expect(await parkAfter(72, [{ status: "running", endedReason: 7, killedMidTurn: "x", parentSessionId: null }])).toMatchObject({ result: "skipped", reason: expect.stringMatching(/not idle/) })
    })
  })

  it("does not act on a tip that moved since the plan", async () => {
    const s = await setup()
    await writeFile(join(s.wt, "work.txt"), "x\n")
    const r = await s.park({}, await out(s.repo, "rev-parse", "main"))
    expect(r).toMatchObject({ result: "skipped", reason: expect.stringMatching(/tip moved/) })
  })

  it("asks when a PR is open, a merge is unfinished, or another repo is nested", async () => {
    const a = await setup()
    await writeFile(join(a.wt, "work.txt"), "x\n")
    const pr: ForgePullRequestRef = { number: 7, state: "open", merged: false, mergedAt: null, headRefName: "feat", headRefOid: a.tip }
    expect(await a.park({ forge: new FakeForge([pr]) })).toMatchObject({ result: "needs-human", reason: expect.stringMatching(/PR #7/) })

    await writeFile(await out(a.wt, "rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD"), `${a.tip}\n`)
    expect(await a.park()).toMatchObject({ result: "needs-human", reason: expect.stringMatching(/unfinished/) })

    const b = await setup()
    await mkdir(join(b.wt, "nested"))
    await execGit(join(b.wt, "nested"), ["init", "-q"])
    await writeFile(join(b.wt, "nested", "f"), "x")
    await execGit(join(b.wt, "nested"), ["add", "."])
    await execGit(join(b.wt, "nested"), ["-c", "user.email=t@e.com", "-c", "user.name=T", "commit", "-q", "-m", "n"])
    expect(await b.park()).toMatchObject({ result: "needs-human", reason: expect.stringMatching(/another git repository/) })
    await untouched(b.wt, b.tip)
  })

  it("asks for a very large file or a changed submodule", async () => {
    const a = await setup()
    await writeFile(join(a.wt, "big.bin"), Buffer.alloc(11 * 1024 * 1024))
    expect(await a.park()).toMatchObject({ result: "needs-human", reason: "big.bin is 11 MB" })
    await untouched(a.wt, a.tip)

    const b = await setup()
    await execGit(b.wt, ["update-index", "--add", "--cacheinfo", `160000,${b.tip},sub`])
    await mkdir(join(b.wt, "sub"))
    expect(await b.park()).toMatchObject({ result: "needs-human", reason: "a submodule changed" })
    expect(await out(b.wt, "rev-parse", "HEAD")).toBe(b.tip)
  })

  it("asks when work exists only in the index", async () => {
    const s = await setup()
    await writeFile(join(s.wt, "staged.txt"), "only copy\n")
    await execGit(s.wt, ["add", "staged.txt"])
    await rm(join(s.wt, "staged.txt"))
    expect(await s.park()).toMatchObject({ result: "needs-human", reason: expect.stringMatching(/^staged content/) })
    expect(await out(s.wt, "show", ":staged.txt")).toBe("only copy")
    fakeGh()
    await s.judge(s.tip)
    expect((await s.publish()).result).toBe("skipped")
  })
})

describe("publish", () => {
  it("pushes, opens a draft PR, then removes the worktree and keeps the branch", async () => {
    const s = await setup()
    const gh = fakeGh()
    await s.judge(s.tip)
    const r = await s.publish({ body: "why" })
    expect(r).toMatchObject({ result: "published", prOpened: true, prUrl: "https://forge.test/pull/1", worktreeRemoved: true })
    expect(await s.remoteTip()).toBe(s.tip)
    expect(await s.listed()).toBe(false)
    expect(await out(s.repo, "rev-parse", "refs/heads/feat")).toBe(s.tip)
    const create = gh.calls.find((c) => c[1] === "create")!
    expect(create).toContain("--draft")
    expect(create[create.indexOf("--base") + 1]).toBe("main")
  })

  it("does not open a second PR when one is open", async () => {
    const s = await setup()
    const gh = fakeGh()
    gh.prs = [{ url: "https://forge.test/pull/9", state: "OPEN" }]
    await s.judge(s.tip)
    expect(await s.publish()).toMatchObject({ result: "published", prOpened: false, prUrl: "https://forge.test/pull/9" })
    expect(gh.calls.some((c) => c[1] === "create")).toBe(false)
  })

  it("never reopens a PR somebody closed without merging", async () => {
    const s = await setup()
    const gh = fakeGh()
    gh.prs = [{ url: "https://forge.test/pull/9", state: "CLOSED" }]
    await s.judge(s.tip)
    expect(await s.publish()).toMatchObject({ result: "needs-human", reason: expect.stringMatching(/closed without merging/) })
    expect(await s.remoteTip()).toBeFalsy()
    expect(await s.listed()).toBe(true)
  })

  it("counts the limit on PRs really opened, and pushes nothing past it", async () => {
    const s = await setup()
    fakeGh()
    await s.judge(s.tip)
    await execGit(s.repo, ["branch", "twin", s.tip])
    const run = (maxNewPrs: number) =>
      resolveLeftovers(
        [
          { action: "publish", branch: "main", sha: s.tip, title: "refused" },
          { action: "publish", branch: "twin", sha: s.tip, title: "a" },
          { action: "publish", branch: "feat", sha: s.tip, path: s.wt, title: "b" },
        ],
        { ...s.options, maxNewPrs },
      )
    expect((await run(0)).map((o) => o.result)).toEqual(["needs-human", "skipped", "skipped"])
    const one = await run(1)
    expect(one.map((o) => o.result)).toEqual(["needs-human", "published", "skipped"])
    expect(one[2]?.reason).toMatch(/limit of new PRs/)
    expect(await s.remoteTip()).toBeFalsy()
    expect(await s.listed()).toBe(true)
  })

  it("never pushes unpushed work to a public repository", async () => {
    const s = await setup()
    fakeGh().visibility = "PUBLIC"
    await s.judge(s.tip)
    expect(await s.publish()).toMatchObject({ result: "needs-human", reason: expect.stringMatching(/public/) })
    expect(await s.remoteTip()).toBeFalsy()
    expect(await s.listed()).toBe(true)
  })

  it("never pushes a secret, even one a later commit removed", async () => {
    const s = await setup()
    fakeGh()
    await writeFile(join(s.wt, "work.txt"), `${FAKE_TOKEN}\n`)
    await execGit(s.wt, ["commit", "-q", "-am", "oops"])
    await writeFile(join(s.wt, "work.txt"), "clean\n")
    await execGit(s.wt, ["commit", "-q", "-am", "remove it"])
    const sha = await out(s.wt, "rev-parse", "HEAD")
    await s.judge(sha)
    expect(await s.publish({ sha })).toMatchObject({ result: "needs-human", reason: expect.stringMatching(/possible secret/) })
    expect(await s.remoteTip()).toBeFalsy()
    expect(await s.listed()).toBe(true)
  })

  it("needs a salvage verdict for this exact tip", async () => {
    const s = await setup()
    const gh = fakeGh()
    expect((await s.publish()).result).toBe("skipped")
    await s.judge(s.tip, "obsolete")
    expect((await s.publish()).result).toBe("skipped")
    expect(gh.calls).toEqual([])
    expect(await s.remoteTip()).toBeFalsy()
  })

  it("does not publish a worktree with a live session or uncommitted changes", async () => {
    const s = await setup()
    fakeGh()
    await s.judge(s.tip)
    expect((await s.publish({}, { liveSessionCwds: [s.wt] })).result).toBe("skipped")
    await writeFile(join(s.wt, "work.txt"), "more\n")
    expect((await s.publish()).result).toBe("skipped")
    expect(await s.remoteTip()).toBeFalsy()
  })

  it("never overwrites commits someone else pushed on the branch", async () => {
    const s = await setup()
    fakeGh()
    await s.judge(s.tip)
    await execGit(s.repo, ["checkout", "-q", "-b", "other"])
    await writeFile(join(s.repo, "o.txt"), "o\n")
    await execGit(s.repo, ["add", "."])
    await execGit(s.repo, ["commit", "-q", "-m", "other"])
    await execGit(s.repo, ["push", "-q", "origin", "other:feat"])
    const theirs = await out(s.repo, "rev-parse", "other")
    expect((await s.publish()).result).toBe("needs-human")
    expect(await s.remoteTip()).toBe(theirs)
    expect(await s.listed()).toBe(true)
  })

  it("respects a pre-push hook that refuses", async () => {
    const s = await setup()
    fakeGh()
    await s.judge(s.tip)
    const hook = join(s.repo, ".git", "hooks", "pre-push")
    await mkdir(join(s.repo, ".git", "hooks"), { recursive: true })
    await writeFile(hook, "#!/bin/sh\necho no >&2\nexit 1\n")
    await chmod(hook, 0o755)
    expect(await s.publish()).toMatchObject({ result: "needs-human", reason: expect.stringMatching(/push refused/) })
    expect(await s.remoteTip()).toBeFalsy()
    expect(await s.listed()).toBe(true)
  })

  it("opens the PR but keeps a worktree that holds gitignored data", async () => {
    const s = await setup()
    fakeGh()
    await s.judge(s.tip)
    await writeFile(join(s.wt, "x.secret-data"), "only copy\n")
    expect(await s.publish()).toMatchObject({ result: "published", worktreeRemoved: false, reason: expect.stringMatching(/dirty|ignored/) })
    expect(await s.listed()).toBe(true)
  })

  it("never publishes the default branch", async () => {
    const s = await setup()
    fakeGh()
    expect((await s.publish({ branch: "main", path: undefined })).result).toBe("needs-human")
  })
})

describe("dry run", () => {
  it("runs the checks and writes nothing", async () => {
    const s = await setup()
    const gh = fakeGh()
    await s.judge(s.tip)
    expect(await s.publish({}, { dryRun: true })).toMatchObject({ result: "would-publish", prOpened: true })
    expect(await s.remoteTip()).toBeFalsy()
    expect(gh.calls.some((c) => c[1] === "create")).toBe(false)
    expect(await s.listed()).toBe(true)
    await writeFile(join(s.wt, "work.txt"), "x\n")
    expect(await s.park({ dryRun: true })).toMatchObject({ result: "would-park" })
    await untouched(s.wt, s.tip)
    await writeFile(join(s.wt, ".env"), "A=b\n")
    expect((await s.park({ dryRun: true })).result).toBe("needs-human")
  })
})

describe("secret scan", () => {
  it("flags secret files and values, not templates, lockfiles or placeholders", () => {
    for (const p of [".env", "a/.env.local", "x/key.pem", "id_ed25519", "credentials.json"]) expect(secretPathFinding(p), p).not.toBeNull()
    for (const p of [".env.example", "src/env.ts", "keys.ts", "tokens.css"]) expect(secretPathFinding(p), p).toBeNull()
    expect(secretTextFinding(`API_KEY="${"x9".repeat(15)}"`)).not.toBeNull()
    expect(secretTextFinding("postgres://u:" + "hunter2222" + "@db/x")).not.toBeNull()
    for (const t of ["const token = process.env.TOKEN", 'password: "changeme"', "integrity: sha512-" + "aB3".repeat(28), "postgres://user:${PASSWORD}@db/x"])
      expect(secretTextFinding(t), t).toBeNull()
  })

  it("reads only the added lines of a diff", () => {
    const diff = (sign: string) => `diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n${sign}${FAKE_TOKEN}\n`
    expect(secretDiffFinding(diff("+"))).toMatchObject({ path: "f" })
    expect(secretDiffFinding(diff("-"))).toBeNull()
  })
})

describe("canary branches", () => {
  async function onCanary(s: Awaited<ReturnType<typeof setup>>) {
    await execGit(s.wt, ["branch", "-m", "canary/main-12-26"])
  }

  it("never parks a worktree whose branch is canary/*", async () => {
    const s = await setup()
    await onCanary(s)
    await writeFile(join(s.wt, "work.txt"), "changed\n")
    expect(await s.park()).toMatchObject({ result: "needs-human", reason: expect.stringMatching(/canary/) })
    await untouched(s.wt, s.tip)
    expect(await out(s.wt, "diff", "--name-only")).toBe("work.txt")
  })

  it("never publishes a canary/* branch, pushes it, opens a PR or removes its worktree", async () => {
    const s = await setup()
    await onCanary(s)
    const gh = fakeGh()
    s.options.verdicts.set({
      name: "canary/main-12-26",
      sha: s.tip,
      triage: { verdict: "salvage", confidence: 0.9, reason: "real work" },
      reviewer: "r",
      repo: "test-repo",
      recordedAt: "2026-11-01T00:00:00.000Z",
    } as BranchVerdictRecord)
    const r = await s.publish({ branch: "canary/main-12-26" })
    expect(r).toMatchObject({ result: "needs-human", reason: expect.stringMatching(/canary/) })
    expect(gh.calls.some((c) => c[1] === "create")).toBe(false)
    expect(await out(s.repo, "ls-remote", s.origin, "refs/heads/canary/*")).toBe("")
    expect(await s.listed()).toBe(true)
  })
})
