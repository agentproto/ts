/**
 * `agentproto sessions show <id> --json` and the throughput block.
 *
 * The descriptor route (`GET /sessions/:id`) does not carry `speed` — it is
 * derived from the usage projection (`GET /sessions/:id/usage`). The text form
 * prints it, so `--json` attaches it too: a JSON consumer must see what the
 * human next to them just saw, without calling the usage route itself.
 *
 * Two things this pins that the route test cannot: the attach happens on the
 * JSON path at all, and an absent measurement stays absent — a session no
 * generation timed carries no `speed` key, never a block of zeroes.
 *
 * Fake-daemon pattern of sessions-json-fields.test.ts: intercept
 * `discoverDaemon` and `httpGetJson` so no socket IO happens.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { runSessions } from "../commands/sessions.js"
import type { SessionDescriptor } from "@agentproto/runtime"

vi.mock("../commands/_daemon-helpers.js", async importOriginal => {
  const orig = await importOriginal<typeof import("../commands/_daemon-helpers.js")>()
  return {
    ...orig,
    discoverDaemon: vi.fn(),
    httpGetJson: vi.fn(),
    printNoDaemonError: vi.fn(),
  }
})

const helpers = await import("../commands/_daemon-helpers.js")
const discoverDaemon = vi.mocked(helpers.discoverDaemon)
const httpGetJson = vi.mocked(helpers.httpGetJson)

const descriptor: SessionDescriptor = {
  id: "sess_speed01",
  kind: "agent-cli",
  workspaceSlug: "default",
  command: "fake-acp",
  pid: 4242,
  status: "running",
  startedAt: "2026-12-27T12:00:00.000Z",
  cwd: "/tmp/ws",
  adapterSlug: "fake",
  busy: false,
  turnsCompleted: 1,
  tokensIn: 900,
  tokensOut: 200,
  usageSource: "adapter",
}

/** 200 output tokens over 2 s of generation: 100 tok/s, no reasoning timed. */
const timedSpeed = {
  outputTokensPerSec: 100,
  textTokensPerSec: 80,
  genWallMs: 2_000,
  textWallMs: 2_500,
  genShare: 0.8,
  textCoverage: 0.95,
}

describe("agentproto sessions show --json — the throughput block", () => {
  let stdoutChunks: string[]
  let stdoutSpy: any

  function routeUsage(usage: () => Promise<unknown>): void {
    httpGetJson.mockImplementation((async (url: string) => {
      if (/\/usage$/.test(url)) return usage()
      return descriptor
    }) as unknown as typeof helpers.httpGetJson)
  }

  beforeEach(() => {
    stdoutChunks = []
    stdoutSpy = vi
      .spyOn(process.stdout as any, "write")
      .mockImplementation((chunk: unknown) => {
        stdoutChunks.push(String(chunk))
        return true
      })
    discoverDaemon.mockResolvedValue({
      found: { url: "http://127.0.0.1:18790", token: "tok" },
      stale: [],
    })
  })

  afterEach(() => {
    stdoutSpy.mockRestore()
    vi.restoreAllMocks()
  })

  it("carries speed on a timed session, and keeps every descriptor field", async () => {
    routeUsage(async () => ({ speed: timedSpeed }))

    const code = await runSessions(["show", "sess_speed01", "--json"])
    expect(code).toBe(0)
    const row = JSON.parse(stdoutChunks.join("")) as Record<string, unknown>
    expect(row.id).toBe("sess_speed01")
    expect(row.tokensOut).toBe(200)
    expect(row.speed).toMatchObject({ outputTokensPerSec: 100, textTokensPerSec: 80 })
  })

  it("omits speed when the usage route measured nothing — absent, never zero", async () => {
    routeUsage(async () => ({}))

    const code = await runSessions(["show", "sess_speed01", "--json"])
    expect(code).toBe(0)
    const row = JSON.parse(stdoutChunks.join("")) as Record<string, unknown>
    expect(row).not.toHaveProperty("speed")
    expect(row.id).toBe("sess_speed01")
  })

  it("still prints the descriptor when the usage route is missing — an older daemon", async () => {
    routeUsage(async () => {
      throw new Error("HTTP 404")
    })

    const code = await runSessions(["show", "sess_speed01", "--json"])
    expect(code).toBe(0)
    const row = JSON.parse(stdoutChunks.join("")) as Record<string, unknown>
    expect(row).not.toHaveProperty("speed")
    expect(row.id).toBe("sess_speed01")
  })
})
