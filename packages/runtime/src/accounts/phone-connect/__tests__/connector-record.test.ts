import { existsSync, mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

import type { SupervisedProcess } from "../../../remote-providers/process-supervisor.js"
import { connectorRecordPath, recordConnector, type RecordConnectorDeps } from "../connector-record.js"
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

function deps(clock: ManualClock, extra: RecordConnectorDeps = {}): RecordConnectorDeps {
  return {
    isAlive: () => true,
    after: (ms, fn) => clock.after(ms, fn),
    now: () => clock.t,
    warn: () => {},
    ...extra,
  }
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
    recordConnector(dir, proc, deps(clock, { fingerprint, retryDelaysMs: [10], retryWindowMs: 100 }))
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
    recordConnector(dir, proc, deps(clock, { fingerprint, retryDelaysMs: [10], retryWindowMs: 100 }))
    expect(existsSync(connectorRecordPath(dir))).toBe(false)
    await clock.run(10)
    expect(JSON.parse(readFileSync(connectorRecordPath(dir), "utf8"))).toMatchObject({ identity: "connector-id" })
    expect(ownerReads).toBe(2)
  })

  it("reads the daemon identity only once after it succeeds", async () => {
    const clock = new ManualClock()
    const dir = workspace()
    const proc = testProc(4244)
    let connectorReads = 0
    let ownerReads = 0
    const fingerprint = (pid: number): string | null => {
      if (pid === proc.pid) return ++connectorReads <= 2 ? null : "connector-id"
      if (pid === process.pid) {
        ownerReads++
        return "daemon-id"
      }
      return null
    }
    recordConnector(dir, proc, deps(clock, { fingerprint, retryDelaysMs: [10, 20], retryWindowMs: 100 }))
    expect(connectorReads).toBe(1)
    expect(ownerReads).toBe(1)
    await clock.run(100)
    expect(JSON.parse(readFileSync(connectorRecordPath(dir), "utf8"))).toMatchObject({ identity: "connector-id" })
    expect(connectorReads).toBe(3)
    expect(ownerReads).toBe(1)
  })

  it("never readable: writes nothing, warns once, and stops trying", async () => {
    const clock = new ManualClock()
    const dir = workspace()
    const proc = testProc(4245)
    let reads = 0
    const warnings: string[] = []
    const fingerprint = (pid: number): string | null => {
      if (pid === proc.pid) reads++
      return null
    }
    recordConnector(
      dir,
      proc,
      deps(clock, { fingerprint, warn: line => warnings.push(line), retryDelaysMs: [10, 10], retryWindowMs: 100 }),
    )
    expect(reads).toBe(1)
    await clock.run(200)
    expect(existsSync(connectorRecordPath(dir))).toBe(false)
    expect(reads).toBe(3)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatch(/identity/)
    await clock.run(200)
    expect(reads).toBe(3)
    expect(warnings).toHaveLength(1)
  })

  it("uses at most seven reads with the default growing delays", async () => {
    const clock = new ManualClock()
    const dir = workspace()
    const proc = testProc(4246)
    let reads = 0
    const warnings: string[] = []
    const fingerprint = (pid: number): string | null => {
      if (pid === proc.pid) reads++
      if (pid === process.pid) return "daemon-id"
      return null
    }
    recordConnector(dir, proc, deps(clock, { fingerprint, warn: line => warnings.push(line) }))
    await clock.run(10_000)
    expect(existsSync(connectorRecordPath(dir))).toBe(false)
    expect(reads).toBe(7)
    expect(warnings).toHaveLength(1)
  })

  it("counts a slow read against the time limit and then warns", async () => {
    const clock = new ManualClock()
    const dir = workspace()
    const proc = testProc(4247)
    let reads = 0
    const warnings: string[] = []
    const fingerprint = (pid: number): string | null => {
      if (pid === proc.pid) {
        reads++
        clock.t += 200
        return null
      }
      if (pid === process.pid) return "daemon-id"
      return null
    }
    recordConnector(dir, proc, deps(clock, { fingerprint, warn: line => warnings.push(line), retryWindowMs: 150 }))
    expect(reads).toBe(1)
    expect(warnings).toHaveLength(1)
    await clock.run(10_000)
    expect(existsSync(connectorRecordPath(dir))).toBe(false)
    expect(reads).toBe(1)
    expect(warnings).toHaveLength(1)
  })

  it("process finished during the wait: writes nothing", async () => {
    const clock = new ManualClock()
    const dir = workspace()
    const proc = testProc(4248)
    let reads = 0
    const fingerprint = (pid: number): string | null => {
      if (pid === proc.pid) reads++
      return null
    }
    recordConnector(dir, proc, deps(clock, { fingerprint, retryDelaysMs: [10], retryWindowMs: 100 }))
    proc.exit()
    await clock.run(100)
    expect(existsSync(connectorRecordPath(dir))).toBe(false)
    expect(reads).toBe(1)
  })

  it("process replaced during the wait: only the new record remains", async () => {
    const clock = new ManualClock()
    const dir = workspace()
    const oldProc = testProc(4249)
    const newProc = testProc(4250)
    let oldReads = 0
    const fingerprint = (pid: number): string | null => {
      if (pid === oldProc.pid) return ++oldReads === 1 ? null : "old-id"
      if (pid === newProc.pid) return "new-id"
      if (pid === process.pid) return "daemon-id"
      return null
    }
    const d = deps(clock, { fingerprint, retryDelaysMs: [10], retryWindowMs: 500 })
    recordConnector(dir, oldProc, d)
    recordConnector(dir, newProc, d)
    expect(JSON.parse(readFileSync(connectorRecordPath(dir), "utf8"))).toMatchObject({ pid: 4250, identity: "new-id" })
    await clock.run(100)
    oldProc.exit()
    expect(JSON.parse(readFileSync(connectorRecordPath(dir), "utf8"))).toMatchObject({ pid: 4250, identity: "new-id" })
  })

  it("a recorded process that exits after it was replaced takes its record with it", async () => {
    const clock = new ManualClock()
    const dir = workspace()
    const oldProc = testProc(4253)
    const newProc = testProc(4254)
    const fingerprint = (pid: number): string | null => (pid === newProc.pid ? null : `id-${pid}`)
    const d = deps(clock, { fingerprint, retryDelaysMs: [10], retryWindowMs: 500 })
    recordConnector(dir, oldProc, d)
    recordConnector(dir, newProc, d)
    expect(JSON.parse(readFileSync(connectorRecordPath(dir), "utf8"))).toMatchObject({ pid: 4253 })
    oldProc.exit()
    expect(existsSync(connectorRecordPath(dir))).toBe(false)
  })

  it("closed during the wait: a late retry does not recreate the record", async () => {
    const clock = new ManualClock()
    const dir = workspace()
    const oldProc = testProc(4251)
    const newProc = testProc(4252)
    let oldReads = 0
    const fingerprint = (pid: number): string | null => {
      if (pid === oldProc.pid) return ++oldReads === 1 ? null : "old-id"
      if (pid === newProc.pid) return "new-id"
      if (pid === process.pid) return "daemon-id"
      return null
    }
    const d = deps(clock, { fingerprint, retryDelaysMs: [10], retryWindowMs: 500 })
    recordConnector(dir, oldProc, d)
    recordConnector(dir, newProc, d)
    newProc.exit()
    expect(existsSync(connectorRecordPath(dir))).toBe(false)
    await clock.run(100)
    expect(existsSync(connectorRecordPath(dir))).toBe(false)
  })
})
