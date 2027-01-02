import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

import { createApprovalsEngine } from "../../../approvals/engine.js"
import { ownerProofFromHumans } from "../../../approvals/owner-proof.js"
import { createSessionEventBus } from "../../../sessions/event-bus.js"
import type { SessionDescriptor } from "../../../sessions/types.js"
import { createDenialMemory } from "../memory.js"
import { createLineSplitter, osDenialsEnabled, startOsDenials, type LogChild } from "../start.js"

const registry = () => ({ list: () => [], get: () => undefined, readOutputTail: () => [], sendMessage: vi.fn(async () => undefined) })

class FakeChild extends EventEmitter implements LogChild {
  stdout = new PassThrough()
  killed = false
  kill(): boolean { this.killed = true; return true }
}

describe("settings", () => {
  it("is on unless turned off", () => {
    expect(osDenialsEnabled({})).toBe(true)
    expect(osDenialsEnabled({ AGENTPROTO_OS_DENIALS: "on" })).toBe(true)
    for (const v of ["off", "0", "false", "NO"]) expect(osDenialsEnabled({ AGENTPROTO_OS_DENIALS: v })).toBe(false)
  })
})

describe("line splitter", () => {
  it("joins chunks, and drops a line that never ends", () => {
    const got: string[] = []
    const split = createLineSplitter(l => got.push(l))
    split("ab"); split("c\nde"); split("f\n\n")
    expect(got).toEqual(["abc", "def", ""])
    split("x".repeat(70_000)); split("\nok\n")
    expect(got.slice(3).filter(Boolean)).toEqual(["ok"])
  })
})

describe("startOsDenials", () => {
  const dirs: string[] = []
  afterEach(() => { vi.useRealTimers(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
  const memory = () => { const d = mkdtempSync(join(tmpdir(), "os-denials-")); dirs.push(d); return createDenialMemory({ file: join(d, "m.json") }) }

  it("does nothing off macOS or when turned off", () => {
    const spawnStream = vi.fn(() => new FakeChild())
    const readRecent = vi.fn()
    startOsDenials({ registry: registry(), platform: "linux", spawnStream, readRecent, memory: memory() })()
    startOsDenials({ registry: registry(), platform: "darwin", env: { AGENTPROTO_OS_DENIALS: "off" }, spawnStream, readRecent, memory: memory() })()
    expect(spawnStream).not.toHaveBeenCalled()
    expect(readRecent).not.toHaveBeenCalled()
  })

  it("starts one reader and a catch-up, kills the reader on stop, and does not restart it after", () => {
    vi.useFakeTimers()
    const child = new FakeChild()
    const spawnStream = vi.fn(() => child)
    const stop = startOsDenials({ registry: registry(), platform: "darwin", spawnStream, readRecent: done => done(""), log: () => {}, memory: memory() })
    expect(spawnStream).toHaveBeenCalledTimes(1)
    stop()
    expect(child.killed).toBe(true)
    child.emit("close")
    vi.advanceTimersByTime(600_000)
    expect(spawnStream).toHaveBeenCalledTimes(1)
  })

  it("starts the reader again after it dies, later each time, and starts over once lines flow", () => {
    vi.useFakeTimers()
    const children: FakeChild[] = []
    const spawnStream = vi.fn(() => { const c = new FakeChild(); children.push(c); return c })
    const stop = startOsDenials({ registry: registry(), platform: "darwin", spawnStream, readRecent: done => done(undefined), log: () => {}, memory: memory() })
    children[0]!.emit("close")
    vi.advanceTimersByTime(29_999)
    expect(spawnStream).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1)
    expect(spawnStream).toHaveBeenCalledTimes(2)
    children[1]!.emit("close")
    vi.advanceTimersByTime(59_999)
    expect(spawnStream).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(1)
    expect(spawnStream).toHaveBeenCalledTimes(3)
    // A healthy line: the delay starts over at 30 s.
    children[2]!.stdout.write(JSON.stringify({ eventMessage: "AUTHREQ_X", timestamp: "2026-12-30 14:32:58.745524+0100" }) + "\n")
    children[2]!.emit("close")
    vi.advanceTimersByTime(30_000)
    expect(spawnStream).toHaveBeenCalledTimes(4)
    stop()
  })

  it("counts the catch-up for the digest and never raises from it", () => {
    vi.useFakeTimers()
    const reg = registry()
    const line = (m: string) => JSON.stringify({ eventMessage: m, timestamp: "2026-12-30 14:32:58.745524+0100" })
    const recent = [
      "AUTHREQ_CTX: msgID=5.1, function=x, service=kTCCServiceSystemPolicyAllFiles, preflight=no, query=1, client_dict=(null), daemon_dict=<private>",
      "AUTHREQ_ATTRIBUTION: msgID=5.1, attribution={accessing={TCCDProcess: identifier=find, pid=500, auid=501, euid=501, binary_path=/usr/bin/find}, },",
      "AUTHREQ_RESULT: msgID=5.1, authValue=0, authReason=0, authVersion=1, desired_auth=0, error=(null),",
    ].map(line).join("\n")
    const logged: string[] = []
    const stop = startOsDenials({ registry: reg, platform: "darwin", spawnStream: () => new FakeChild(), readRecent: done => done(recent), log: l => logged.push(l), memory: memory() })
    vi.advanceTimersByTime(24 * 3600_000)
    expect(logged.some(l => /replayed=1/.test(l))).toBe(true)
    expect(reg.sendMessage).not.toHaveBeenCalled()
    stop()
  })
})

describe("from a log line to the owner's card", () => {
  const dirs: string[] = []
  afterEach(() => { vi.useRealTimers(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

  it("opens one card for a replayed denial, tells the agent, and opens the pane on the owner's yes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "os-denials-"))
    dirs.push(dir)
    const events = createSessionEventBus()
    const engine = createApprovalsEngine({ homeDir: join(dir, "approvals"), sessionEvents: events, channels: ["chat"], owner: ownerProofFromHumans(["42"], "chat")! })
    const sent: string[] = []
    const opened: string[] = []
    let tail: string[] = []
    const session = { id: "sess_a", status: "running", pid: process.pid } as SessionDescriptor
    const child = new FakeChild()
    const stop = startOsDenials({
      registry: { list: () => [session], get: () => session, readOutputTail: () => tail, sendMessage: async msg => void sent.push(msg.text) },
      platform: "darwin",
      spawnStream: () => child,
      readRecent: done => done(""),
      log: () => {},
      memory: createDenialMemory({ file: join(dir, "m.json") }),
      approvals: engine,
      sessionEvents: events,
      openSettings: async url => void opened.push(url),
    })
    const line = (m: string) => JSON.stringify({ eventMessage: m, timestamp: "2026-12-30 14:32:58.745524+0100" }) + "\n"
    const proc = (role: string, id: string, pid: number, path: string) => `${role}={TCCDProcess: identifier=${id}, pid=${pid}, auid=501, euid=501, binary_path=${path}}`
    child.stdout.write(
      [
        "AUTHREQ_CTX: msgID=7.1, function=x, service=kTCCServiceSystemPolicyAllFiles, preflight=no, query=1, client_dict=(null), daemon_dict=<private>",
        `AUTHREQ_ATTRIBUTION: msgID=7.1, attribution={${proc("responsible", "node", process.pid, "/opt/example/bin/node")}, ${proc("accessing", "find", process.pid, "/usr/bin/find")}, },`,
        "AUTHREQ_RESULT: msgID=7.1, authValue=0, authReason=0, authVersion=1, desired_auth=0, error=(null),",
      ].map(line).join(""),
    )
    tail = ["find: /example: Operation not permitted"]
    await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 8_000 })
    expect(sent[0]).toContain("The owner has been asked.")
    const cards = engine.list({ status: "pending" })
    expect(cards).toHaveLength(1)
    await engine.decideByChannel(cards[0]!.id, "approve", "chat", { ipAddress: "x", userAgent: "x", actorId: "42" })
    await vi.waitFor(() => expect(sent).toHaveLength(2))
    expect(opened).toEqual(["x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"])
    stop()
    engine.dispose()
  }, 15_000)
})
