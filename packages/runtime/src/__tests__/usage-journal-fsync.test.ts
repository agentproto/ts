/**
 * The usage journal's opt-in fsync knob (`usage.journal.fsync`): off by
 * default, one `fsync` per append when enabled, and the records still follow
 * the same dense `seq` either way.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

const fsyncCalls = vi.hoisted(() => ({ count: 0 }))

vi.mock("node:fs", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs")>()
  return {
    ...actual,
    fsyncSync: (fd: number) => {
      fsyncCalls.count += 1
      return actual.fsyncSync(fd)
    },
  }
})

import {
  appendUsageJournal,
  resetUsageJournalState,
  setUsageJournalFsync,
} from "../accounts/usage-journal.js"
import { createGateway } from "../index.js"

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })
}

const TS = "2026-07-24T12:34:56.789Z"

let home: string
let prevHome: string | undefined

beforeEach(() => {
  prevHome = process.env.AGENTPROTO_HOME
  home = mkdtempSync(join(tmpdir(), "usage-journal-fsync-"))
  process.env.AGENTPROTO_HOME = home
  fsyncCalls.count = 0
  resetUsageJournalState()
  setUsageJournalFsync(false)
})

afterEach(() => {
  resetUsageJournalState()
  setUsageJournalFsync(false)
  if (prevHome === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = prevHome
  rmSync(home, { recursive: true, force: true })
})

function seqs(): number[] {
  return readFileSync(join(home, "usage", "records-2026-07-24.jsonl"), "utf8")
    .split("\n")
    .filter(l => l.trim() !== "")
    .map(l => (JSON.parse(l) as { seq: number }).seq)
}

describe("usage journal fsync", () => {
  it("does not fsync by default and fsyncs every append once enabled", () => {
    appendUsageJournal({ sessionId: "s", transcriptSeq: 1, ts: TS, usage: { source: "none" } })
    expect(fsyncCalls.count).toBe(0)

    setUsageJournalFsync(true)
    appendUsageJournal({ sessionId: "s", transcriptSeq: 2, ts: TS, usage: { source: "none" } })
    expect(fsyncCalls.count).toBe(1)

    appendUsageJournal({ sessionId: "s", transcriptSeq: 3, ts: TS, usage: { source: "none" } })
    expect(fsyncCalls.count).toBe(2)

    setUsageJournalFsync(false)
    appendUsageJournal({ sessionId: "s", transcriptSeq: 4, ts: TS, usage: { source: "none" } })
    expect(fsyncCalls.count).toBe(2)
    expect(seqs()).toEqual([1, 2, 3, 4])
  })

  it("fsyncs a newly created day file and its parent directory", () => {
    setUsageJournalFsync(true)
    appendUsageJournal({ sessionId: "s", transcriptSeq: 1, ts: TS, usage: { source: "none" } })
    expect(fsyncCalls.count).toBe(2)
  })

  it("daemon boot applies usage.journal.fsync from config.json", async () => {
    writeFileSync(join(home, "config.json"), JSON.stringify({ usage: { journal: { fsync: true } } }), "utf8")
    const workspace = join(home, "workspace")
    mkdirSync(workspace, { recursive: true })
    const gateway = await createGateway({
      workspace,
      specs: [],
      port: await freePort(),
      boot: false,
      persist: false,
      persistPath: join(home, "sessions.json"),
    })
    try {
      // Resetting the journal caches must not drop the configured knob.
      resetUsageJournalState()
      fsyncCalls.count = 0
      appendUsageJournal({ sessionId: "s", transcriptSeq: 1, ts: TS, usage: { source: "none" } })
      expect(fsyncCalls.count).toBe(2)
    } finally {
      await gateway.stop()
    }
  })
})
