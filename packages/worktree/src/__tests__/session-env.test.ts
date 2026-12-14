import { describe, it, expect, afterEach } from "vitest"
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  parseSessionEnvFile,
  sessionEnvFilePath,
  ensureSessionEnvFile,
  SESSION_ENV_RELATIVE_PATH,
} from "../session-env.js"

const cleanupPaths: string[] = []

afterEach(() => {
  while (cleanupPaths.length) {
    rmSync(cleanupPaths.pop()!, { recursive: true, force: true })
  }
})

function mkdtemp(): string {
  const dir = mkdtempSync(join(tmpdir(), "session-env-"))
  cleanupPaths.push(dir)
  return dir
}

function git(cwd: string, args: string[]): void {
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, stdio: "pipe" })
}

function absoluteGitDir(worktreePath: string): string {
  return execFileSync("git", ["-C", worktreePath, "rev-parse", "--absolute-git-dir"], {
    encoding: "utf8",
  }).trim()
}

function makeLinkedWorktree(): { main: string; wt: string } {
  const base = mkdtemp()
  const main = join(base, "main")
  const wt = join(base, "wt")
  execFileSync("git", ["init", main], { stdio: "pipe" })
  git(main, ["commit", "--allow-empty", "-m", "init"])
  execFileSync("git", ["-C", main, "worktree", "add", wt], { stdio: "pipe" })
  return { main, wt }
}

describe("parseSessionEnvFile", () => {
  it("parses plain KEY=VALUE lines", () => {
    expect(parseSessionEnvFile("FOO=bar\nBAZ=qux\n")).toEqual({ FOO: "bar", BAZ: "qux" })
  })

  it("parses export KEY=VALUE lines", () => {
    expect(parseSessionEnvFile("export FOO=bar\n")).toEqual({ FOO: "bar" })
  })

  it("strips ONE pair of matching surrounding quotes, nothing else", () => {
    expect(
      parseSessionEnvFile(`A='single'\nB="double"\nC='no closing\nD=has"inner\nE="mixed'"\nF=''\n`),
    ).toEqual({ A: "single", B: "double", C: "'no closing", D: 'has"inner', E: `mixed'`, F: "" })
  })

  it("ignores blank lines and # comments", () => {
    expect(parseSessionEnvFile("\n   \n# a comment\nFOO=bar\n  # indented comment\n")).toEqual({
      FOO: "bar",
    })
  })

  it("skips invalid lines: no =, empty key, key with a bad character", () => {
    expect(parseSessionEnvFile("NOVALUE\n=x\n1BAD=x\nBAD KEY=x\n")).toEqual({})
  })

  it("drops reserved keys: AGENTPROTO_*, PATH, HOME, NODE_OPTIONS and the session identity vars", () => {
    expect(
      parseSessionEnvFile(
        "AGENTPROTO_SESSION_ID=sess_forged\n" +
          "AGENTPROTO_WORKSPACE_SLUG=forged\n" +
          "AGENTPROTO_PARENT_SESSION_ID=sess_forged\n" +
          "PATH=/evil\n" +
          "HOME=/evil\n" +
          "NODE_OPTIONS=--inspect\n" +
          "FOO=ok\n",
      ),
    ).toEqual({ FOO: "ok" })
  })

  it("lets later lines win", () => {
    expect(parseSessionEnvFile("FOO=first\nFOO=second\nexport FOO=third\n")).toEqual({
      FOO: "third",
    })
  })

  it("keeps a value containing = intact", () => {
    expect(parseSessionEnvFile("A=b=c\n")).toEqual({ A: "b=c" })
  })
})

describe("sessionEnvFilePath", () => {
  it("resolves a real linked worktree's file to <git-dir>/agentproto/session.env", async () => {
    const { wt } = makeLinkedWorktree()
    const path = await sessionEnvFilePath(wt)
    expect(path).toBe(join(absoluteGitDir(wt), "agentproto", "session.env"))
  })

  it("returns undefined outside any git worktree", async () => {
    expect(await sessionEnvFilePath(mkdtemp())).toBeUndefined()
  })
})

describe("ensureSessionEnvFile", () => {
  it("creates the directory and an empty file in the worktree's git dir, idempotently", async () => {
    const { wt } = makeLinkedWorktree()
    const path = await ensureSessionEnvFile(wt)
    expect(path).toBe(join(absoluteGitDir(wt), SESSION_ENV_RELATIVE_PATH))
    expect(existsSync(path!)).toBe(true)
    expect(readFileSync(path!, "utf8")).toBe("")
    // A second ensure keeps the content (append-mode creation, no truncate).
    await ensureSessionEnvFile(wt)
    expect(readFileSync(path!, "utf8")).toBe("")
  })
})
