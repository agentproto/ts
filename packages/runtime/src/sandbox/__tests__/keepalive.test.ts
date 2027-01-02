import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import type { SandboxProbeResult } from "@agentproto/sandbox"
import { runSandboxKeepAlivePass, type SandboxKeepAliveDeps } from "../keepalive.js"
import { readSandboxLedger, recordSandboxBoot, type SandboxLedgerEntry } from "../ledger.js"

const NOW = Date.parse("2030-01-01T00:00:00.000Z")
const inMinutes = (m: number) => new Date(NOW + m * 60_000).toISOString()

const row = (over: Partial<SandboxLedgerEntry> = {}): SandboxLedgerEntry => ({
  sandboxId: "sbx_1",
  provider: "fake",
  state: "connected",
  keepAlive: true,
  createdAt: inMinutes(-60),
  updatedAt: inMinutes(-60),
  ...over,
})

function setup(probe: SandboxProbeResult, rows: SandboxLedgerEntry[] = [row()]) {
  const extendTimeout = vi.fn(async () => {})
  const stop = vi.fn(async () => {})
  const connectForExec = vi.fn(async () => ({ mcpUrl: "https://box/mcp", sandboxId: "sbx_1", stop, extendTimeout }))
  const emit = vi.fn()
  const recordLiveness = vi.fn()
  const deps: SandboxKeepAliveDeps = {
    resolveProvider: async () => ({ provider: { probe: async () => probe, connectForExec } }),
    isSessionLive: id => id === "sess_live",
    emit,
    recordLiveness,
    readLedger: () => rows,
    now: () => NOW,
    reported: new Set(),
  }
  return { deps, connectForExec, extendTimeout, stop, emit, recordLiveness }
}

describe("runSandboxKeepAlivePass", () => {
  it("renews a running box whose lease ends soon, and never stops it", async () => {
    const t = setup({ alive: true, status: "running", endsAt: inMinutes(5) })
    await expect(runSandboxKeepAlivePass(t.deps)).resolves.toEqual([{ sandboxId: "sbx_1", action: "renewed" }])
    expect(t.extendTimeout).toHaveBeenCalledWith(45 * 60_000)
    expect(t.stop).not.toHaveBeenCalled()
    expect(t.emit).not.toHaveBeenCalled()
  })

  it("does not report a renewal when the box handle cannot extend its lease", async () => {
    const t = setup({ alive: true, status: "running", endsAt: inMinutes(5) })
    t.connectForExec.mockResolvedValueOnce({ mcpUrl: "https://box/mcp", sandboxId: "sbx_1", stop: t.stop } as never)
    await expect(runSandboxKeepAlivePass(t.deps)).resolves.toEqual([{ sandboxId: "sbx_1", action: "failed" }])
    expect(t.stop).not.toHaveBeenCalled()
  })

  it("leaves a running box alone when its lease is long or not reported", async () => {
    for (const endsAt of [inMinutes(30), undefined]) {
      const t = setup({ alive: true, status: "running", ...(endsAt ? { endsAt } : {}) })
      await expect(runSandboxKeepAlivePass(t.deps)).resolves.toEqual([{ sandboxId: "sbx_1", action: "ok" }])
      expect(t.connectForExec).not.toHaveBeenCalled()
    }
  })

  it("resumes an unexpectedly paused box and reports it", async () => {
    const t = setup({ alive: true, status: "paused" }, [row({ originSessionId: "sess_a" })])
    await expect(runSandboxKeepAlivePass(t.deps)).resolves.toEqual([{ sandboxId: "sbx_1", action: "resumed" }])
    expect(t.connectForExec).toHaveBeenCalledWith("sbx_1", expect.anything(), {
      env: {},
      keepAlive: true,
      reattach: true,
    })
    expect(t.emit).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "sandbox:unexpected-pause",
        status: "paused",
        resumed: true,
        originSessionId: "sess_a",
      }),
    )
  })

  it("lets a provider that sleeps when idle sleep, but still resumes a stopped box", async () => {
    for (const [status, action] of [["paused", "ok"], ["stopped", "resumed"]] as const) {
      const t = setup({ alive: true, status })
      const resolve = t.deps.resolveProvider
      t.deps.resolveProvider = async slug => {
        const handle = await resolve(slug)
        return handle && { ...handle, capabilities: { sleepsWhenIdle: true } }
      }
      await expect(runSandboxKeepAlivePass(t.deps)).resolves.toEqual([{ sandboxId: "sbx_1", action }])
      expect(t.emit).toHaveBeenCalledTimes(status === "paused" ? 0 : 1)
    }
  })

  it("reports a failing resume once, not on every pass", async () => {
    const t = setup({ alive: true, status: "paused" })
    t.connectForExec.mockRejectedValue(new Error("quota"))
    await runSandboxKeepAlivePass(t.deps)
    await runSandboxKeepAlivePass(t.deps)
    expect(t.emit).toHaveBeenCalledTimes(1)
    expect(t.emit).toHaveBeenCalledWith(expect.objectContaining({ resumed: false, error: "quota" }))
  })

  it("ignores rows that are not keepAlive, paused on purpose, or left by dead sessions", async () => {
    const t = setup({ alive: true, status: "paused" }, [
      row({ keepAlive: false }),
      row({ state: "paused" }),
      row({ attachedSessions: ["sess_dead"] }),
    ])
    await expect(runSandboxKeepAlivePass(t.deps)).resolves.toEqual([{ sandboxId: "sbx_1", action: "skipped" }])
    expect(t.connectForExec).not.toHaveBeenCalled()
  })

  it("does not resume a box the daemon paused while it was being probed", async () => {
    const t = setup({ alive: true, status: "paused" })
    let reads = 0
    t.deps.readLedger = () => [row(reads++ === 0 ? {} : { state: "paused" })]
    await runSandboxKeepAlivePass(t.deps)
    expect(t.connectForExec).not.toHaveBeenCalled()
  })

  it("marks a vanished box gone", async () => {
    const t = setup({ alive: false, status: "gone" })
    await runSandboxKeepAlivePass(t.deps)
    expect(t.recordLiveness).toHaveBeenCalledWith("sbx_1", false)
    expect(t.connectForExec).not.toHaveBeenCalled()
  })
})

describe("ledger keepAlive", () => {
  it("survives a later stamp and is cleared by an explicit false", () => {
    const dir = mkdtempSync(join(tmpdir(), "keepalive-"))
    const path = join(dir, "sandboxes.json")
    const stamp = (keepAlive?: boolean) => {
      recordSandboxBoot({ sandboxId: "sbx_1", provider: "e2b", state: "connected", keepAlive, path })
      return readSandboxLedger(path)[0]?.keepAlive
    }
    expect(stamp(true)).toBe(true)
    expect(stamp()).toBe(true)
    expect(stamp(false)).toBeUndefined()
    rmSync(dir, { recursive: true, force: true })
  })
})
