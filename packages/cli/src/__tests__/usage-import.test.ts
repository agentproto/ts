import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { runUsage } from "../commands/usage.js"
import * as helpers from "../commands/_daemon-helpers.js"

vi.mock("../commands/_daemon-helpers.js", async importOriginal => {
  const orig = await importOriginal<typeof import("../commands/_daemon-helpers.js")>()
  return {
    ...orig,
    discoverDaemon: vi.fn(),
  }
})

const discoverDaemon = vi.mocked(helpers.discoverDaemon)

describe("agentproto usage import", () => {
  let home: string
  let prevHome: string | undefined
  let prevAgentprotoHome: string | undefined
  let stdoutChunks: string[]
  let stdoutSpy: any

  beforeEach(() => {
    prevHome = process.env.HOME
    prevAgentprotoHome = process.env.AGENTPROTO_HOME
    home = mkdtempSync(join(tmpdir(), "cli-usage-import-"))
    process.env.HOME = home
    process.env.AGENTPROTO_HOME = join(home, ".agentproto")
    stdoutChunks = []
    stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      stdoutChunks.push(String(chunk))
      return true
    }) as never)
    discoverDaemon.mockResolvedValue({ stale: [] } as never)
  })

  afterEach(() => {
    stdoutSpy.mockRestore()
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    if (prevAgentprotoHome === undefined) delete process.env.AGENTPROTO_HOME
    else process.env.AGENTPROTO_HOME = prevAgentprotoHome
    rmSync(home, { recursive: true, force: true })
  })

  it("prints the import result as JSON and is replayable", async () => {
    const sessionDir = join(home, ".agentproto", "sessions", "sess_cli")
    mkdirSync(sessionDir, { recursive: true })
    writeFileSync(
      join(sessionDir, "events.jsonl"),
      JSON.stringify({
        seq: 1,
        ts: "2026-07-20T10:00:00.000Z",
        kind: "usage_snapshot",
        sessionId: "sess_cli",
        costUsd: 0.25,
        tokensIn: 10,
        tokensOut: 5,
        source: "computed",
      }) + "\n",
      "utf8",
    )

    expect(await runUsage(["import", "--json"])).toBe(0)
    expect(JSON.parse(stdoutChunks.join(""))).toMatchObject({
      sessionsScanned: 1,
      snapshotsFound: 1,
      imported: 1,
      alreadyPresent: 0,
      failed: 0,
    })

    stdoutChunks = []
    expect(await runUsage(["import", "--json"])).toBe(0)
    expect(JSON.parse(stdoutChunks.join(""))).toMatchObject({
      imported: 0,
      alreadyPresent: 1,
      failed: 0,
    })
  })

  it("rejects an unknown argument", async () => {
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation((() => true) as never)
    try {
      expect(await runUsage(["import", "--bogus"])).toBe(2)
    } finally {
      errSpy.mockRestore()
    }
  })

  it("refuses while a daemon is running, printing JSON on request", async () => {
    discoverDaemon.mockResolvedValue({
      found: { url: "http://127.0.0.1:18790", token: undefined },
      stale: [],
    } as never)
    expect(await runUsage(["import", "--json"])).toBe(1)
    expect(JSON.parse(stdoutChunks.join(""))).toMatchObject({ error: "daemon_running" })
  })

  it("reports a failed append with exit 1 and JSON output", async () => {
    const sessionDir = join(home, ".agentproto", "sessions", "sess_fail")
    mkdirSync(sessionDir, { recursive: true })
    writeFileSync(
      join(sessionDir, "events.jsonl"),
      JSON.stringify({
        seq: 1,
        ts: "2026-07-20T10:00:00.000Z",
        kind: "usage_snapshot",
        sessionId: "sess_fail",
        costUsd: 0.25,
        source: "computed",
      }) + "\n",
      "utf8",
    )
    const dayFile = join(
      home,
      ".agentproto",
      "usage",
      `records-${new Date().toISOString().slice(0, 10)}.jsonl`,
    )
    mkdirSync(dayFile, { recursive: true })

    expect(await runUsage(["import", "--json"])).toBe(1)
    expect(JSON.parse(stdoutChunks.join(""))).toMatchObject({
      snapshotsFound: 1,
      imported: 0,
      failed: 1,
    })
  })
})
