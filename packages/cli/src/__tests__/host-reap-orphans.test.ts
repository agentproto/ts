/** `agentproto host reap-orphans`: usage checks, dry-run payload and refusals. */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { reapAnswerFromHttpError, runHostReapOrphans } from "../commands/host-reap-orphans.js"

const io = vi.hoisted(() => ({ calls: [] as { url: string; body: unknown }[], reply: undefined as unknown, fail: undefined as unknown }))

vi.mock("../commands/_daemon-helpers.js", () => ({
  discoverDaemon: async () => ({ found: { url: "http://daemon.test", token: "t" } }),
  printNoDaemonError: () => undefined,
  httpPostJson: async (url: string, body: unknown) => {
    io.calls.push({ url, body })
    if (io.fail) throw io.fail
    return io.reply
  },
}))

let out = ""
let err = ""
beforeEach(() => {
  io.calls = []
  io.reply = undefined
  io.fail = undefined
  out = ""
  err = ""
  vi.spyOn(process.stdout, "write").mockImplementation(((c: string) => {
    out += String(c)
    return true
  }) as typeof process.stdout.write)
  vi.spyOn(process.stderr, "write").mockImplementation(((c: string) => {
    err += String(c)
    return true
  }) as typeof process.stderr.write)
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe("agentproto host reap-orphans", () => {
  it("rejects a non-numeric --pid and a missing reason/pid with --apply", async () => {
    expect(await runHostReapOrphans(["--apply", "--pid", "abc", "--reason", "x"])).toBe(64)
    expect(await runHostReapOrphans(["--apply", "--reason", "x"])).toBe(64)
    expect(await runHostReapOrphans(["--apply", "--pid", "10"])).toBe(64)
    expect(await runHostReapOrphans(["--grace", "99999"])).toBe(64)
    expect(io.calls).toEqual([])
  })

  it("a dry run posts apply:false and renders the plan", async () => {
    io.reply = {
      ok: true,
      applied: false,
      message: "1 orphan",
      candidates: [
        {
          rootPid: 946,
          pids: [946],
          command: "camofox-ondemand",
          elapsedSec: 7200,
          cpuPercent: 75,
          rssBytes: 1024,
          reason: "adapter-config marker in command line",
        },
      ],
    }
    expect(await runHostReapOrphans([])).toBe(0)
    expect(io.calls[0]).toEqual({ url: "http://daemon.test/host/orphans/reap", body: { apply: false } })
    expect(out).toContain("946")
    expect(out).toContain("Dry run: nothing signalled")
  })

  it("--apply posts the whitelist and the reason", async () => {
    io.reply = {
      ok: true,
      applied: true,
      message: "reaped 1/1 orphan group(s)",
      candidates: [],
      outcomes: [{ rootPid: 946, pids: [946], signal: "SIGTERM", exited: true }],
    }
    expect(await runHostReapOrphans(["--apply", "--pid", "946", "--reason", "host saturated", "--grace", "2000"])).toBe(0)
    expect(io.calls[0]).toEqual({
      url: "http://daemon.test/host/orphans/reap",
      body: { apply: true, roots: [946], reason: "host saturated", graceMs: 2000 },
    })
  })

  it("exits 3 and shows the refusals the daemon returned", async () => {
    io.fail = new Error(
      `HTTP 403: ${JSON.stringify({ ok: false, applied: true, candidates: [], message: "reaped 0/1", refusals: [{ rootPid: 9, code: "not-found", message: "not an orphan now" }] })}`,
    )
    expect(await runHostReapOrphans(["--apply", "--pid", "9", "--reason", "x"])).toBe(3)
    expect(err).toContain("refused 9 (not-found)")
  })

  it("reapAnswerFromHttpError ignores errors that are not the route's answer", () => {
    expect(reapAnswerFromHttpError(new Error("connect ECONNREFUSED"))).toBeUndefined()
    expect(reapAnswerFromHttpError(new Error("HTTP 500: oops"))).toBeUndefined()
  })
})
