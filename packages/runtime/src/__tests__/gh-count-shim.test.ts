/**
 * Counting mode of the `gh` shim: driven against a FAKE `gh`.
 * Contract: outputs and exit code identical to the real gh, one journal line
 * per call, never a full argument / body / token, fail-open on any journal
 * problem.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"

import { classifyGhArgs } from "../git/buckets.js"
import { aggregateGhJournal, readGhJournal } from "../git/call-journal.js"
import { buildGhShimEnv, GH_COUNT_LOG_ENV, GH_COUNT_MAX_BYTES_ENV, renderGhShimScript, resolveGhCount } from "../git/provenance-shim.js"

const TOKEN = "ghp_SECRETTOKEN1234567890"
let dir: string
let shim: string
let log: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gh-count-"))
  const shimDir = join(dir, "shim")
  const realDir = join(dir, "real")
  mkdirSync(shimDir)
  mkdirSync(realDir)
  shim = join(shimDir, "gh")
  writeFileSync(shim, renderGhShimScript({ nodePath: process.execPath }))
  chmodSync(shim, 0o755)
  // Fake gh: echoes stdout/stderr, exits with $FAKE_EXIT (default 0).
  writeFileSync(
    join(realDir, "gh"),
    '#!/bin/sh\necho "out:$*"\necho "err:$*" >&2\nexit ${FAKE_EXIT:-0}\n',
  )
  chmodSync(join(realDir, "gh"), 0o755)
  log = join(dir, "calls.jsonl")
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const countEnv = buildGhShimEnv({
    shimDir: join(dir, "shim"),
    basePath: `${join(dir, "real")}${delimiter}/usr/bin${delimiter}/bin`,
    countLog: log,
    provenance: false,
  })
  return { ...process.env, ...countEnv, AGENTPROTO_SESSION_ID: "sess_test1", ...extra }
}
function run(args: string[], e: NodeJS.ProcessEnv) {
  return spawnSync(shim, args, { encoding: "utf8", env: e })
}
const lines = () =>
  readFileSync(log, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l) as Record<string, unknown>)

describe("gh counting shim", () => {
  it("is off by default", () => {
    expect(resolveGhCount({})).toBe(false)
    expect(resolveGhCount({ AGENTPROTO_GH_COUNT: "1" })).toBe(true)
    expect(buildGhShimEnv({ shimDir: "/s", basePath: "/b" })[GH_COUNT_LOG_ENV]).toBeUndefined()
  })

  it("passes output and exit code through and writes one line per call", () => {
    for (const code of ["0", "3"]) {
      const r = run(["pr", "view", "123", "--json", "state"], env({ FAKE_EXIT: code }))
      expect(r.status).toBe(Number(code))
      expect(r.stdout).toBe("out:pr view 123 --json state\n")
      expect(r.stderr).toBe("err:pr view 123 --json state\n")
    }
    const l = lines()
    expect(l).toHaveLength(2)
    expect(l[0]).toMatchObject({ session: "sess_test1", command: "pr view", bucket: "graphql", exit: 0 })
    expect(l[1]).toMatchObject({ exit: 3 })
    expect(typeof l[0]!.ms).toBe("number")
  })

  it("never journals full arguments, bodies or tokens", () => {
    run(["api", "-X", "PATCH", `repos/acme/widgets/pulls/42/files?token=${TOKEN}`, "-f", `body=${TOKEN} hello`], env())
    run(["pr", "create", "--title", "private title", "--body", TOKEN], env())
    const raw = readFileSync(log, "utf8")
    expect(raw).not.toContain(TOKEN)
    expect(raw).not.toContain("private title")
    expect(raw).not.toContain("acme")
    expect(raw).not.toContain("widgets")
    const l = lines()
    expect(l[0]).toMatchObject({ command: "api", bucket: "core", endpoint: "repos/{owner}/{repo}/pulls/{n}/files" })
    expect(l[1]).toMatchObject({ command: "pr create" })
    expect(l[1]!.endpoint).toBeUndefined()
  })

  it("fails open when the journal cannot be written", () => {
    const e = env({ [GH_COUNT_LOG_ENV]: join(dir, "no", "such", "dir", "calls.jsonl") })
    const r = run(["run", "view", "9"], { ...e, FAKE_EXIT: "5" })
    expect(r.status).toBe(5)
    expect(r.stdout).toBe("out:run view 9\n")
    expect(existsSync(join(dir, "no"))).toBe(false)
    const dirAsFile = run(["run", "view", "9"], env({ [GH_COUNT_LOG_ENV]: dir }))
    expect(dirAsFile.status).toBe(0)
    expect(dirAsFile.stdout).toBe("out:run view 9\n")
  })

  it("counting alone leaves provenance-eligible commands untouched (no side calls)", () => {
    run(["pr", "edit", "7", "--body", "x"], env())
    run(["pr", "create", "--title", "t"], env())
    const l = lines()
    expect(l.map(x => x.command)).toEqual(["pr edit", "pr create"])
    expect(l.some(x => x.side)).toBe(false)
  })

  it("classifies like gh-buckets (drift guard)", () => {
    const cases = [
      ["pr", "view", "1"],
      ["-R", "o/r", "pr", "diff", "2"],
      ["api", "graphql", "-f", "query=x"],
      ["api", "rate_limit"],
      ["api", "repos/o/r/actions/runs"],
      ["run", "view", "3"],
      ["frobnicate", "x"],
    ]
    for (const c of cases) run(c, env())
    const l = lines()
    cases.forEach((c, i) => {
      const k = classifyGhArgs(c)
      expect(l[i]).toMatchObject({ command: k.command, bucket: k.bucket })
    })
  })

  it("is read back per session by the journal reader, ignoring torn lines", async () => {
    run(["pr", "view", "1"], env())
    run(["run", "view", "2"], env({ AGENTPROTO_SESSION_ID: "sess_other" }))
    writeFileSync(log, readFileSync(log, "utf8") + '{"torn":\nnot json\n')
    const rep = await readGhJournal(3600_000, { path: log })
    expect(rep.total).toBe(2)
    expect(rep.bySession["sess_test1"]).toMatchObject({ total: 1, byBucket: { graphql: 1 } })
    expect(rep.bySession["sess_other"]).toMatchObject({ total: 1, byBucket: { core: 1 } })
    expect((await readGhJournal(1000, { path: join(dir, "missing") })).total).toBe(0)
    expect(aggregateGhJournal(readFileSync(log, "utf8"), 1000, Date.now() + 3600_000).total).toBe(0)
  })

  it("keeps side calls out of the per-session counts (reported apart)", () => {
    const now = new Date().toISOString()
    const mk = (side?: boolean) =>
      JSON.stringify({ t: now, session: "s1", command: "pr view", bucket: "graphql", exit: 0, ms: 1, ...(side ? { side: true } : {}) })
    const rep = aggregateGhJournal([mk(), mk(true), mk(true)].join("\n"), 3600_000)
    expect(rep.total).toBe(1)
    expect(rep.bySession["s1"]!.total).toBe(1)
    expect(rep.sideTotal).toBe(2)
  })

  it("rotates the journal past the cap and reads both generations, bounded", async () => {
    const e = env({ [GH_COUNT_MAX_BYTES_ENV]: "300" })
    for (let i = 0; i < 6; i++) run(["pr", "view", String(i)], e)
    expect(existsSync(`${log}.1`)).toBe(true)
    expect(readFileSync(log, "utf8").length).toBeLessThan(600)
    const rep = await readGhJournal(3600_000, { path: log })
    expect(rep.total).toBe(6)
    // A tiny read cap keeps only the newest lines of each file, never throws.
    const small = await readGhJournal(3600_000, { path: log, maxReadBytes: 150 })
    expect(small.total).toBeGreaterThan(0)
    expect(small.total).toBeLessThan(6)
  })
})
