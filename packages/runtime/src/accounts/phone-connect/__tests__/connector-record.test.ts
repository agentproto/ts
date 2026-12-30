import { existsSync, mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

import type { SupervisedProcess } from "../../../remote-providers/process-supervisor.js"
import { connectorRecordPath, recordConnector } from "../connector-record.js"
import { ManualClock } from "./support.js"

type TestProc = SupervisedProcess & { exit(): void }

function testProc(pid: number): TestProc {
  const exits: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = []
  return {
    pid,
    kill() {},
    onExit(cb) {
      exits.push(cb)
    },
    exit() {
      exits.splice(0).forEach(cb => cb(null, "SIGTERM"))
    },
  }
}

function workspace(): string {
  return mkdtempSync(join(tmpdir(), "pc-record-"))
}

describe("the connector record and a late identity read", () => {
  it("records the connector when the first read is null and the next one is readable", async () => {
    const clock = new ManualClock()
    const dir = workspace()
    const proc = testProc(4242)
    let connectorReads = 0
    const fingerprint = (pid: number): string | null => {
      if (pid === proc.pid) return ++connectorReads === 1 ? null : "connector-id"
      if (pid === process.pid) return "daemon-id"
      return null
    }
    recordConnector(dir, proc, {
      fingerprint,
      isAlive: () => true,
      after: (ms, fn) => clock.after(ms, fn),
      warn: () => {},
      retryDelayMs: 10,
      retryWindowMs: 30,
    })
    expect(existsSync(connectorRecordPath(dir))).toBe(false)
    await clock.run(10)
    expect(JSON.parse(readFileSync(connectorRecordPath(dir), "utf8"))).toEqual({
      pid: 4242,
      identity: "connector-id",
      owner: { pid: process.pid, identity: "daemon-id" },
    })
  })

  it("retries the daemon identity too", async () => {
    const clock = new ManualClock()
    const dir = workspace()
    const proc = testProc(4243)
    let ownerReads = 0
    const fingerprint = (pid: number): string | null => {
      if (pid === proc.pid) return "connector-id"
      if (pid === process.pid) return ++ownerReads === 1 ? null : "daemon-id"
      return null
    }
    recordConnector(dir, proc, {
      fingerprint,
      isAlive: () => true,
      after: (ms, fn) => clock.after(ms, fn),
      warn: () => {},
      retryDelayMs: 10,
      retryWindowMs: 30,
    })
    expect(existsSync(connectorRecordPath(dir))).toBe(false)
    await clock.run(10)
    expect(JSON.parse(readFileSync(connectorRecordPath(dir), "utf8"))).toMatchObject({ identity: "connector-id" })
    expect(ownerReads).toBe(2)
  })

  it("never readable: writes nothing, warns once, and stops trying", async () => {
    const clock = new ManualClock()
    const dir = workspace()
    const proc = testProc(4244)
    let reads = 0
    const warnings: string[] = []
    recordConnector(dir, proc, {
      fingerprint: () => {
        reads++
        return null
      },
      isAlive: () => true,
      after: (ms, fn) => clock.after(ms, fn),
      warn: line => warnings.push(line),
      retryDelayMs: 10,
      retryWindowMs: 20,
    })
    expect(reads).toBe(1)
    await clock.run(200)
    expect(existsSync(connectorRecordPath(dir))).toBe(false)
    expect(reads).toBe(2)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatch(/identity/)
    await clock.run(200)
    expect(reads).toBe(2)
    expect(warnings).toHaveLength(1)
  })

  it("process finished during the wait: writes nothing", async () => {
    const clock = new ManualClock()
    const dir = workspace()
    const proc = testProc(4245)
    let reads = 0
    recordConnector(dir, proc, {
      fingerprint: () => {
        reads++
        return null
      },
      isAlive: () => true,
      after: (ms, fn) => clock.after(ms, fn),
      warn: () => {},
      retryDelayMs: 10,
      retryWindowMs: 30,
    })
    proc.exit()
    await clock.run(100)
    expect(existsSync(connectorRecordPath(dir))).toBe(false)
    expect(reads).toBe(1)
  })

  it("process replaced during the wait: only the new record remains", async () => {
    const clock = new ManualClock()
    const dir = workspace()
    const oldProc = testProc(4246)
    const newProc = testProc(4247)
    let oldReads = 0
    const fingerprint = (pid: number): string | null => {
      if (pid === oldProc.pid) return ++oldReads === 1 ? null : "old-id"
      if (pid === newProc.pid) return "new-id"
      if (pid === process.pid) return "daemon-id"
      return null
    }
    const deps = {
      fingerprint,
      isAlive: () => true,
      after: (ms: number, fn: () => void) => clock.after(ms, fn),
      warn: () => {},
      retryDelayMs: 10,
      retryWindowMs: 500,
    }
    recordConnector(dir, oldProc, deps)
    recordConnector(dir, newProc, deps)
    expect(JSON.parse(readFileSync(connectorRecordPath(dir), "utf8"))).toMatchObject({ pid: 4247, identity: "new-id" })
    await clock.run(100)
    oldProc.exit()
    expect(JSON.parse(readFileSync(connectorRecordPath(dir), "utf8"))).toMatchObject({ pid: 4247, identity: "new-id" })
  })

  it("closed during the wait: a late retry does not recreate the record", async () => {
    const clock = new ManualClock()
    const dir = workspace()
    const oldProc = testProc(4248)
    const newProc = testProc(4249)
    let oldReads = 0
    const fingerprint = (pid: number): string | null => {
      if (pid === oldProc.pid) return ++oldReads === 1 ? null : "old-id"
      if (pid === newProc.pid) return "new-id"
      if (pid === process.pid) return "daemon-id"
      return null
    }
    const deps = {
      fingerprint,
      isAlive: () => true,
      after: (ms: number, fn: () => void) => clock.after(ms, fn),
      warn: () => {},
      retryDelayMs: 10,
      retryWindowMs: 500,
    }
    recordConnector(dir, oldProc, deps)
    recordConnector(dir, newProc, deps)
    newProc.exit()
    expect(existsSync(connectorRecordPath(dir))).toBe(false)
    await clock.run(100)
    expect(existsSync(connectorRecordPath(dir))).toBe(false)
  })
})
