/**
 * `agentproto usage rollup` human output against a daemon that predates the
 * `type` dimension. `httpGetJson` validates nothing, so an older daemon's
 * rollup arrives without `byType`; the printer must drop the section, not throw
 * on `.length`. Driven through `runUsage` — the real CLI path — rather than the
 * private printer.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as helpers from "../commands/_daemon-helpers.js"
import { runUsage } from "../commands/usage.js"

vi.mock("../commands/_daemon-helpers.js", async importOriginal => {
  const orig = await importOriginal<typeof import("../commands/_daemon-helpers.js")>()
  return {
    ...orig,
    discoverDaemon: vi.fn(),
    httpGetJson: vi.fn(),
    printNoDaemonError: vi.fn(),
  }
})

const discoverDaemon = vi.mocked(helpers.discoverDaemon)
const httpGetJson = vi.mocked(helpers.httpGetJson)

const BUCKET = { spentUsd: 1.5, tokensIn: 100, tokensOut: 40, unpricedTokens: 0 }

/** A rollup shaped like an older daemon's: no `byType` key at all. */
function legacyRollup() {
  return {
    window: "7d",
    windowMs: 604_800_000,
    basis: "local-estimate",
    now: "2026-01-01T00:00:00.000Z",
    windowStart: "2025-12-25T00:00:00.000Z",
    sessionsConsidered: 1,
    total: BUCKET,
    byProfile: [{ profileRef: "claude-max", ...BUCKET }],
    byModel: [{ model: "claude-sonnet-4-5", ...BUCKET }],
    byHarness: [{ harness: "claude-code", ...BUCKET }],
  }
}

describe("agentproto usage rollup human output", () => {
  let stdoutChunks: string[]
  let stdoutSpy: any

  beforeEach(() => {
    stdoutChunks = []
    stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      stdoutChunks.push(String(chunk))
      return true
    }) as any)
    discoverDaemon.mockResolvedValue({
      found: { url: "http://127.0.0.1:18790", token: undefined },
      stale: [],
    } as never)
  })

  afterEach(() => {
    stdoutSpy.mockRestore()
    vi.clearAllMocks()
  })

  it("omits the by type section when the daemon returns no byType", async () => {
    httpGetJson.mockResolvedValue(legacyRollup() as never)

    const code = await runUsage(["rollup", "--window", "7d"])
    const out = stdoutChunks.join("")

    expect(code).toBe(0)
    expect(out).toContain("TOTAL")
    expect(out).toContain("by harness")
    expect(out).not.toContain("by type")
  })

  it("prints the by type section when the daemon returns it", async () => {
    httpGetJson.mockResolvedValue({
      ...legacyRollup(),
      byType: [
        { type: "ci", ...BUCKET },
        { type: "local", ...BUCKET },
      ],
    } as never)

    const code = await runUsage(["rollup", "--window", "7d"])
    const out = stdoutChunks.join("")

    expect(code).toBe(0)
    expect(out).toContain("by type")
    expect(out).toContain("  ci  ")
    expect(out).toContain("  local  ")
  })
})
