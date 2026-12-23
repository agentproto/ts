/**
 * `agentproto workspace remote <apply|credential|verify>`: real git
 * repositories under a temp HOME, a spied keychain, and a stubbed `fetch`.
 */

import { execFileSync } from "node:child_process"
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { KeychainStore } from "@agentproto/auth"

import { runRemoteCredential, type RemoteVerifyReport } from "../commands/workspace-remote-local.js"
import { runWorkspace } from "../commands/workspace.js"

const TOKEN = "ghp_FAKE_TOKEN_DO_NOT_LEAK_0002"
const URL_ = "https://github.com/acme/repo.git"
const SSH_ORIGIN = "git@github.com-work:acme/repo.git"

// Each test runs many real git processes, slow on a loaded machine.
vi.setConfig({ testTimeout: 30_000 })

let saved: Record<string, string | undefined>
let home: string
let repo: string
let out: string[]
let err: string[]

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
}
const localConfig = (cwd = repo) => readFile(join(cwd, ".git", "config"), "utf8")

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "agp-ws-remote-local-")))
  saved = Object.fromEntries(
    ["HOME", "PATH", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_DIR"].map(k => [k, process.env[k]]),
  )
  process.env.HOME = home
  process.env.GIT_CONFIG_GLOBAL = join(home, "gitconfig")
  process.env.GIT_CONFIG_NOSYSTEM = "1"
  repo = join(home, "repo")
  git(home, "init", "-q", repo)
  git(repo, "remote", "add", "origin", SSH_ORIGIN)
  git(repo, "config", "remote.origin.pushurl", SSH_ORIGIN)
  out = []
  err = []
  vi.spyOn(process.stdout, "write").mockImplementation(c => (out.push(String(c)), true))
  vi.spyOn(process.stderr, "write").mockImplementation(c => (err.push(String(c)), true))
  vi.spyOn(KeychainStore.prototype, "read").mockImplementation(async ref =>
    ref.path === "my.slot" ? { value: TOKEN, kind: "pat" } : undefined,
  )
  expect(await runWorkspace(["add", repo, "--slug", "repo"])).toBe(0)
  expect(await runWorkspace(["remote", "set", "repo", "--url", URL_, "--credential-ref", "my.slot"])).toBe(0)
  out.length = 0
})

afterEach(async () => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await rm(home, { recursive: true, force: true })
})

describe("workspace remote apply", () => {
  it("points origin at the registered URL and never writes the token", async () => {
    expect(await runWorkspace(["remote", "apply", "repo"])).toBe(0)
    expect(git(repo, "remote", "get-url", "--push", "origin")).toBe(URL_)
    expect(git(repo, "config", "credential.https://github.com.useHttpPath")).toBe("true")
    expect(git(repo, "config", "--get-all", "credential.https://github.com.helper")).toBe(
      "!agentproto workspace remote credential repo",
    )
    for (const text of [await localConfig(), out.join(""), err.join("")]) expect(text).not.toContain(TOKEN)
  })

  it("--revert restores the settings from before the first apply, even after a second one", async () => {
    git(repo, "config", "core.sshCommand", "ssh -o ServerAliveInterval=60")
    const keys = ["remote.origin.url", "remote.origin.pushurl", "core.sshCommand"]
    const before = keys.map(k => git(repo, "config", "--get-all", k))
    expect(await runWorkspace(["remote", "apply", "repo", "--block-ssh"])).toBe(0)
    expect(git(repo, "config", "core.sshCommand")).toContain("false")
    expect(await runWorkspace(["remote", "apply", "repo"])).toBe(0)
    expect(git(repo, "config", "core.sshCommand")).toBe(before[2])
    expect(await runWorkspace(["remote", "apply", "repo", "--revert"])).toBe(0)
    expect(keys.map(k => git(repo, "config", "--get-all", k))).toEqual(before)
    expect(await localConfig()).not.toMatch(/credential|agentproto/)
  })

  it("--dry-run changes nothing", async () => {
    const before = await localConfig()
    expect(await runWorkspace(["remote", "apply", "repo", "--dry-run"])).toBe(0)
    expect(await localConfig()).toBe(before)
    expect(out.join("")).toContain(URL_)
  })

  it("refuses when origin is another repository", async () => {
    git(repo, "remote", "set-url", "origin", "git@github.com:other/public.git")
    const before = await localConfig()
    expect(await runWorkspace(["remote", "apply", "repo"])).toBe(2)
    expect(await localConfig()).toBe(before)
    expect(err.join("")).toContain("other/public")
  })

  it("refuses the same path on another host", async () => {
    for (const origin of ["git@gitlab.com:acme/repo.git", "https://gitlab.com/acme/repo.git"]) {
      git(repo, "remote", "set-url", "origin", origin)
      const before = await localConfig()
      expect(await runWorkspace(["remote", "apply", "repo"])).toBe(2)
      expect(await localConfig()).toBe(before)
    }
  })

  it("rejects --revert with --dry-run or --block-ssh, and changes nothing", async () => {
    await runWorkspace(["remote", "apply", "repo"])
    const before = await localConfig()
    for (const flag of ["--dry-run", "--block-ssh"]) {
      expect(await runWorkspace(["remote", "apply", "repo", "--revert", flag])).toBe(2)
      expect(await localConfig()).toBe(before)
    }
  })

  it("works without an origin, and --revert removes the one it added", async () => {
    git(repo, "remote", "remove", "origin")
    expect(await runWorkspace(["remote", "apply", "repo"])).toBe(0)
    expect(git(repo, "remote", "get-url", "origin")).toBe(URL_)
    expect(await runWorkspace(["remote", "apply", "repo", "--revert"])).toBe(0)
    expect(git(repo, "remote")).toBe("")
  })

  it("refuses a folder inside another repository and leaves that one alone", async () => {
    const inner = join(repo, "nested")
    await mkdir(inner)
    await runWorkspace(["add", inner, "--slug", "nested"])
    await runWorkspace(["remote", "set", "nested", "--url", URL_, "--credential-ref", "my.slot"])
    const before = await localConfig()
    expect(await runWorkspace(["remote", "apply", "nested"])).toBe(2)
    expect(await localConfig()).toBe(before)
  })

  it("ignores an inherited GIT_DIR", async () => {
    const other = join(home, "other")
    git(home, "init", "-q", other)
    const before = await localConfig(other)
    process.env.GIT_DIR = join(other, ".git")
    const code = await runWorkspace(["remote", "apply", "repo"])
    delete process.env.GIT_DIR
    expect(code).toBe(0)
    expect(await localConfig(other)).toBe(before)
    expect(git(repo, "remote", "get-url", "origin")).toBe(URL_)
  })

  it("refuses without a stored token", async () => {
    await runWorkspace(["remote", "set", "repo", "--url", URL_, "--credential-ref", "empty.slot"])
    const before = await localConfig()
    expect(await runWorkspace(["remote", "apply", "repo"])).toBe(2)
    expect(await localConfig()).toBe(before)
    expect(err.join("")).toContain("--token-stdin")
  })

  it.skipIf(process.platform === "win32")("makes git ask the helper with the repository path", async () => {
    await runWorkspace(["remote", "apply", "repo"])
    const bin = join(home, "bin")
    await mkdir(bin)
    await writeFile(
      join(bin, "agentproto"),
      `#!/bin/sh\necho "$@" > "${home}/argv"\ncat > "${home}/request"\nprintf 'username=u\\npassword=p\\n'\n`,
    )
    await chmod(join(bin, "agentproto"), 0o755)
    process.env.PATH = `${bin}${delimiter}${process.env.PATH}`
    execFileSync("git", ["credential", "fill"], { cwd: repo, input: `url=${URL_}\n\n` })
    expect((await readFile(join(home, "argv"), "utf8")).trim()).toBe("workspace remote credential repo get")
    expect(await readFile(join(home, "request"), "utf8")).toContain("path=acme/repo.git")
  })
})

describe("workspace remote credential", () => {
  async function ask(path: string, operation = "get", host = "github.com"): Promise<string> {
    out.length = 0
    const input = (async function* () {
      yield `protocol=https\nhost=${host}\npath=${path}\n\n`
    })()
    expect(await runRemoteCredential(["repo", operation], input)).toBe(0)
    return out.join("")
  }

  it("answers for the registered repository, LFS included", async () => {
    for (const path of ["acme/repo.git", "acme/repo", "acme/repo.git/info/lfs"]) {
      expect(await ask(path)).toBe(`username=x-access-token\npassword=${TOKEN}\n`)
    }
  })

  it("gives nothing for another repository or host", async () => {
    for (const path of ["acme/public.git", "acme/repo-2.git", "acme", ""]) {
      expect(await ask(path)).toBe("quit=1\n")
    }
    expect(await ask("acme/repo.git", "get", "evil.example")).toBe("quit=1\n")
  })

  it("ignores store and erase", async () => {
    expect(await ask("acme/repo.git", "erase")).toBe("")
    expect(await ask("acme/repo.git", "store")).toBe("")
  })
})

describe("workspace remote verify", () => {
  function stubGithub(opts: { writable: string[]; repos?: string[]; expires?: string; reposStatus?: number }): void {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const url = new URL(input)
        if (url.hostname === "api.github.com") {
          if (url.pathname === "/user/repos") {
            const names = opts.repos ?? ["acme/repo"]
            return new Response(JSON.stringify(names.map(full_name => ({ full_name }))), {
              status: opts.reposStatus ?? 200,
            })
          }
          return new Response("{}", {
            headers: opts.expires ? { "github-authentication-token-expiration": opts.expires } : {},
          })
        }
        const name = url.pathname.replace(/^\/|\.git\/info\/refs$/g, "")
        return new Response("", { status: opts.writable.includes(name) ? 200 : 403 })
      }),
    )
  }
  async function verify(...flags: string[]): Promise<{ code: number; report: RemoteVerifyReport }> {
    out.length = 0
    const code = await runWorkspace(["remote", "verify", "repo", "--json", ...flags])
    expect(out.join("")).not.toContain(TOKEN)
    return { code, report: JSON.parse(out.join("")) as RemoteVerifyReport }
  }
  const inDays = (n: number) =>
    new Date(Date.now() + n * 86_400_000 + 60_000).toISOString().slice(0, 19).replace("T", " ") + " UTC"

  it("passes a token limited to the repository", async () => {
    stubGithub({ writable: ["acme/repo"], repos: ["acme/repo", "acme/public"], expires: inDays(60) })
    const { code, report } = await verify()
    expect(code).toBe(0)
    expect(report).toMatchObject({ write: "yes", otherWritable: [], daysLeft: 60, incomplete: false, ok: true })
  })

  it("fails when the token writes to another repository", async () => {
    stubGithub({ writable: ["acme/repo", "acme/public"], repos: ["acme/repo", "acme/public"] })
    const { code, report } = await verify()
    expect(code).toBe(1)
    expect(report.otherWritable).toEqual(["acme/public"])
  })

  it("fails when the token cannot write, or expires soon", async () => {
    stubGithub({ writable: [] })
    expect((await verify()).code).toBe(1)
    stubGithub({ writable: ["acme/repo"], expires: inDays(5) })
    expect((await verify()).report).toMatchObject({ daysLeft: 5, ok: false })
    expect((await verify("--warn-days", "2")).code).toBe(0)
  })

  it("fails on an expired token and rejects a bad --warn-days", async () => {
    stubGithub({ writable: [], expires: inDays(-3) })
    expect((await verify()).report.problems).toContain("the token has expired")
    expect(await runWorkspace(["remote", "verify", "repo", "--warn-days", "soon"])).toBe(2)
  })

  it("reports a missing token as a failed check", async () => {
    await runWorkspace(["remote", "set", "repo", "--url", URL_, "--credential-ref", "empty.slot"])
    const { code, report } = await verify()
    expect(code).toBe(1)
    expect(report).toMatchObject({ write: "unknown", ok: false })
  })

  it("only checks write access on a host other than github.com", async () => {
    await runWorkspace(["remote", "set", "repo", "--url", "https://git.example/acme/repo.git"])
    stubGithub({ writable: ["acme/repo"] })
    const { code, report } = await verify()
    expect(code).toBe(0)
    expect(report).toMatchObject({ write: "yes", otherWritable: null, expiresAt: null })
  })

  it("does not report ok when the repositories cannot be listed", async () => {
    stubGithub({ writable: ["acme/repo"], reposStatus: 500 })
    const { code, report } = await verify()
    expect(code).toBe(1)
    expect(report.incomplete).toBe(true)
  })
})
