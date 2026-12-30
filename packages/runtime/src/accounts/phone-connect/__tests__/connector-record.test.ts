/**
 * The record of the connector, with real processes. Also run on Windows in CI (`phone-connect-windows.yml`): the
 * identity of a process comes from PowerShell there, not from `/proc` or `ps`.
 */
import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

import type { SupervisedProcess } from "../../../remote-providers/process-supervisor.js"
import { fingerprintProcess, isPidAlive } from "../../../tunnels/process-identity.js"
import { connectorRecordPath, recordConnector, stopLeftConnector } from "../connector-record.js"

/** How many reads of each identity still fail. */
const failing = vi.hoisted(() => ({ daemon: 0, connector: 0 }))
vi.mock("../../../tunnels/process-identity.js", async importOriginal => {
  const real = await importOriginal<typeof import("../../../tunnels/process-identity.js")>()
  const fingerprintProcess: typeof real.fingerprintProcess = (pid, readInfo) => {
    const who = pid === process.pid ? "daemon" : "connector"
    if (failing[who] === 0) return real.fingerprintProcess(pid, readInfo)
    failing[who]--
    return null
  }
  return { ...real, fingerprintProcess }
})

/** Each read starts PowerShell on Windows. */
const SLOW = { timeout: 60_000 }

const children: ChildProcess[] = []
afterEach(() => {
  Object.assign(failing, { daemon: 0, connector: 0 })
  vi.restoreAllMocks()
  for (const c of children.splice(0)) c.kill("SIGKILL")
})

function start(): { proc: SupervisedProcess; pid: number; exited: Promise<void> } {
  const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true })
  children.push(c)
  const exited = new Promise<void>(resolve => c.once("exit", () => resolve()))
  return { proc: { pid: c.pid ?? null, kill: s => void c.kill(s), onExit: cb => void c.once("exit", cb) }, pid: c.pid!, exited }
}
const workspace = (): string => mkdtempSync(join(tmpdir(), "pc-rec-"))

describe("the record of the connector", () => {
  it("this machine lets the daemon identify itself and a process it just started", SLOW, () => {
    const { pid } = start()
    const w = workspace()
    recordConnector(w, start().proc)
    expect(existsSync(connectorRecordPath(w))).toBe(true)
    const [daemon, child] = [fingerprintProcess(process.pid), fingerprintProcess(pid)]
    expect(daemon).toMatch(/^[0-9a-f]{32}$/)
    expect(child).toMatch(/^[0-9a-f]{32}$/)
    expect(child).not.toBe(daemon)
    // the same process gives the same identity later: that is what the next start compares
    expect(fingerprintProcess(pid)).toBe(child)
  })

  it("lets the next start stop the connector of a daemon that is gone", SLOW, async () => {
    const w = workspace()
    const { proc, pid, exited } = start()
    recordConnector(w, proc)
    const path = connectorRecordPath(w)
    const saved = JSON.parse(readFileSync(path, "utf8")) as { pid: number; owner: { identity: string } }
    expect(saved.pid).toBe(pid)
    saved.owner.identity = "another process"
    writeFileSync(path, JSON.stringify(saved))
    stopLeftConnector(w)
    await exited
    expect(existsSync(path)).toBe(false)
  })

  it("is written when the first read of each identity fails", SLOW, () => {
    Object.assign(failing, { daemon: 1, connector: 1 })
    const w = workspace()
    recordConnector(w, start().proc)
    expect(existsSync(connectorRecordPath(w))).toBe(true)
  })

  it("refuses a connector it cannot identify on a machine where processes can be", SLOW, () => {
    failing.connector = Infinity
    const w = workspace()
    expect(() => recordConnector(w, start().proc)).toThrow("could not be recorded")
    expect(existsSync(connectorRecordPath(w))).toBe(false)
  })

  it("keeps the connector, and says so, on a machine where no process can be identified", SLOW, () => {
    Object.assign(failing, { daemon: Infinity, connector: Infinity })
    const said = vi.spyOn(console, "error").mockImplementation(() => {})
    const w = workspace()
    const { proc, pid } = start()
    recordConnector(w, proc)
    expect(isPidAlive(pid)).toBe(true)
    expect(existsSync(connectorRecordPath(w))).toBe(false)
    expect(said).toHaveBeenCalledOnce()
  })
})
