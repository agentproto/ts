import { describe, it, expect, afterEach } from "vitest"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  parseSessionEnvText,
  loadWorktreeSessionEnv,
  SESSION_ENV_RELATIVE_PATH,
} from "../git/session-env-file.js"
import { SESSION_ID_ENV, WORKSPACE_SLUG_ENV } from "../sessions/env.js"

const cleanups: string[] = []

afterEach(() => {
  while (cleanups.length) rmSync(cleanups.pop()!, { recursive: true, force: true })
})

function git(cwd: string, args: string[]): void {
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, stdio: "pipe" })
}

function absoluteGitDir(worktreePath: string): string {
  return execFileSync("git", ["-C", worktreePath, "rev-parse", "--absolute-git-dir"], {
    encoding: "utf8",
  }).trim()
}

function writeSessionEnv(worktreePath: string, content: string): void {
  const dir = join(absoluteGitDir(worktreePath), "agentproto")
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "session.env"), content, "utf8")
}

function makeLinkedWorktree(): { main: string; wt: string } {
  const base = mkdtempSync(join(tmpdir(), "rt-session-env-"))
  cleanups.push(base)
  const main = join(base, "main")
  const wt = join(base, "wt")
  execFileSync("git", ["init", main], { stdio: "pipe" })
  git(main, ["commit", "--allow-empty", "-m", "init"])
  execFileSync("git", ["-C", main, "worktree", "add", wt], { stdio: "pipe" })
  return { main, wt }
}

describe("parseSessionEnvText", () => {
  it("parses KEY=VALUE and export KEY=VALUE lines, strips one pair of matching quotes", () => {
    expect(
      parseSessionEnvText("A=1\nexport B=2\nC='quoted'\nD=\"quoted\"\nE='no closing\nF=''\n"),
    ).toEqual({ A: "1", B: "2", C: "quoted", D: "quoted", E: "'no closing", F: "" })
  })

  it("ignores blank lines and # comments, skips invalid lines, keeps a value containing =", () => {
    expect(parseSessionEnvText("\n# c\n  # indented\nNOVALUE\n=x\n1BAD=x\nA=b=c\n")).toEqual({
      A: "b=c",
    })
  })

  it("drops reserved keys and lets later lines win", () => {
    expect(
      parseSessionEnvText(
        "PATH=/evil\nHOME=/evil\nNODE_OPTIONS=--inspect\n" +
          `${SESSION_ID_ENV}=sess_forged\n${WORKSPACE_SLUG_ENV}=forged\n` +
          "AGENTPROTO_X=1\nA=first\nA=second\n",
      ),
    ).toEqual({ A: "second" })
  })
})

describe("loadWorktreeSessionEnv", () => {
  it("reads <git-dir>/agentproto/session.env of a linked worktree containing the cwd", () => {
    const { wt } = makeLinkedWorktree()
    writeSessionEnv(wt, "FOO=bar\n")
    expect(loadWorktreeSessionEnv(wt)).toEqual({ FOO: "bar" })
  })

  it("walks up to the worktree root from a subdirectory cwd", () => {
    const { wt } = makeLinkedWorktree()
    writeSessionEnv(wt, "FOO=bar\n")
    expect(loadWorktreeSessionEnv(join(wt, "sub", "dir"))).toEqual({ FOO: "bar" })
  })

  it("returns {} with no file, outside any worktree, or an undefined cwd", () => {
    const { wt } = makeLinkedWorktree()
    expect(loadWorktreeSessionEnv(wt)).toEqual({})
    expect(loadWorktreeSessionEnv(mkdtempSync(join(tmpdir(), "rt-session-env-none-")))).toEqual({})
    expect(loadWorktreeSessionEnv(undefined)).toEqual({})
  })

  it("resolves a PRIMARY checkout's own .git dir too", () => {
    const { main } = makeLinkedWorktree()
    writeSessionEnv(main, "FOO=main\n")
    expect(loadWorktreeSessionEnv(main)).toEqual({ FOO: "main" })
  })
})
