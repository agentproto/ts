/**
 * `agentproto cron run` output: a fired run prints its result, while a job
 * whose run is already in progress says so instead of showing a stale result.
 * Follows the fake-daemon pattern of cron-notify.test.ts.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { runCron } from "../commands/cron.js"

vi.mock("../commands/_daemon-helpers.js", async importOriginal => {
  const orig = await importOriginal<typeof import("../commands/_daemon-helpers.js")>()
  return {
    ...orig,
    discoverDaemon: vi.fn(),
    httpPostJson: vi.fn(),
    printNoDaemonError: vi.fn(),
  }
})

const helpers = await import("../commands/_daemon-helpers.js")
const discoverDaemon = vi.mocked(helpers.discoverDaemon)
const httpPostJson = vi.mocked(helpers.httpPostJson)

describe("agentproto cron run output", () => {
  let stdout: string[]
  let stdoutSpy: any

  beforeEach(() => {
    stdout = []
    stdoutSpy = vi
      .spyOn(process.stdout as any, "write")
      .mockImplementation((chunk: unknown) => {
        stdout.push(String(chunk))
        return true
      })
    discoverDaemon.mockResolvedValue({
      found: { url: "http://127.0.0.1:18790", token: "tok" },
      stale: [],
    })
  })

  afterEach(() => {
    stdoutSpy.mockRestore()
    vi.resetAllMocks()
  })

  it("reports an already-running job instead of a stale result", async () => {
    httpPostJson.mockResolvedValue({
      jobId: "job_1",
      fired: false,
      sessionId: "sess_running",
      result: { ok: true, summary: "stale summary" },
    })
    const code = await runCron(["run", "job_1"])
    expect(code).toBe(0)
    const out = stdout.join("")
    expect(out).toContain("already running")
    expect(out).toContain("sess_running")
    expect(out).not.toContain("stale summary")
  })

  it("prints the fired run's result and the spawned session", async () => {
    httpPostJson.mockResolvedValue({
      jobId: "job_1",
      fired: true,
      sessionId: "sess_9",
      result: { ok: true, summary: "done" },
    })
    const code = await runCron(["run", "job_1"])
    expect(code).toBe(0)
    const out = stdout.join("")
    expect(out).toContain("fired")
    expect(out).toContain("sess_9")
    expect(out).toContain("done")
  })
})
