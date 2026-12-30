import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { runHostGuardException, type GuardExceptionDeps } from "../commands/host-guard-exception.js"

let home: string
let errors: string
const NOW = Date.parse("2030-01-01T00:00:00.000Z")

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "guard-exception-"))
  errors = ""
  vi.spyOn(process.stdout, "write").mockImplementation(() => true)
  vi.spyOn(process.stderr, "write").mockImplementation(text => {
    errors += String(text)
    return true
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  rmSync(home, { recursive: true, force: true })
})

function deps(over: Partial<GuardExceptionDeps> = {}): GuardExceptionDeps {
  return {
    home,
    env: {},
    now: () => NOW,
    ancestors: () => new Set([50]),
    sessions: async () => [
      { id: "sess_a", pid: 4242, alive: true },
      { id: "sess_b", pid: null, alive: true },
    ],
    ...over,
  }
}

const file = (): string => join(home, "command-guard", "exceptions", "sess_a.json")
const ARGS = ["--session", "sess_a", "--reason", "release hotfix"]

describe("agentproto host guard-exception", () => {
  it("writes an exception bound to the daemon's pid for the session, then revokes it", async () => {
    expect(await runHostGuardException([...ARGS, "--minutes", "5"], deps())).toBe(0)
    expect(JSON.parse(readFileSync(file(), "utf8"))).toEqual({
      sessionId: "sess_a",
      pid: 4242,
      reason: "release hotfix",
      expiresAt: "2030-01-01T00:05:00.000Z",
    })
    expect(await runHostGuardException(["--session", "sess_a", "--revoke"], deps())).toBe(0)
    expect(existsSync(file())).toBe(false)
  })

  it("journals each exception granted or revoked, and only those", async () => {
    const lines = (): unknown[] =>
      readFileSync(join(home, "command-guard", "journal.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l))
    await runHostGuardException([...ARGS, "--minutes", "5"], deps())
    await runHostGuardException(["--session", "sess_a", "--revoke"], deps())
    await runHostGuardException(["--session", "sess_a", "--revoke"], deps())
    await runHostGuardException(ARGS, deps({ env: { AGENTPROTO_SESSION_ID: "sess_a" } }))
    expect(lines()).toEqual([
      {
        t: "2030-01-01T00:00:00.000Z",
        decision: "exception-granted",
        session: "sess_a",
        pid: 4242,
        reason: "release hotfix",
        expiresAt: "2030-01-01T00:05:00.000Z",
      },
      { t: "2030-01-01T00:00:00.000Z", decision: "exception-revoked", session: "sess_a" },
    ])
  })

  it.each([
    ["a shell naming a session", { env: { AGENTPROTO_SESSION_ID: "sess_a" } }],
    ["a process descending from a session", { ancestors: () => new Set([4242]) }],
    ["an unknown process tree", { ancestors: () => null }],
  ])("refuses from %s", async (_label, over) => {
    expect(await runHostGuardException(ARGS, deps(over))).toBe(1)
    expect(errors).toContain("operator")
    expect(existsSync(file())).toBe(false)
  })

  it.each([
    ["an unknown session", ["--session", "sess_z", "--reason", "x"], 1],
    ["a session with no process", ["--session", "sess_b", "--reason", "x"], 1],
    ["no reason", ["--session", "sess_a"], 2],
    ["a path as session id", ["--session", "../x", "--reason", "x"], 2],
    ["too long a duration", [...ARGS, "--minutes", "100000"], 2],
  ])("rejects %s", async (_label, args, code) => {
    expect(await runHostGuardException(args, deps())).toBe(code)
    expect(existsSync(file())).toBe(false)
  })
})
