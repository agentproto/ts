import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const { SandboxNotFoundError, getInfo, connect } = vi.hoisted(() => ({
  SandboxNotFoundError: class SandboxNotFoundError extends Error {},
  getInfo: vi.fn(),
  connect: vi.fn(),
}))
vi.mock("e2b", () => ({ Sandbox: { getInfo, connect }, SandboxNotFoundError }))

import { e2bDriver } from "../e2b-driver.js"

const cfg = { healthCommand: "true", historyCommand: "true", boxHoldPath: "/tmp/hold", resumeTimeoutMs: 1000 }

beforeEach(() => {
  getInfo.mockReset()
  connect.mockReset()
})
afterEach(() => vi.useRealTimers())

describe("e2bDriver.probe", () => {
  it("a paused box is reported paused without running anything in it (the in-box hold marker cannot protect it)", async () => {
    getInfo.mockResolvedValue({ state: "paused", endAt: new Date() })
    const p = await e2bDriver(cfg).probe("sbx1")
    expect(p.state).toBe("paused")
    expect(p.boxHold).toBeUndefined()
    expect(connect).not.toHaveBeenCalled()
  })

  it("a missing box is reported missing", async () => {
    getInfo.mockRejectedValue(new SandboxNotFoundError("gone"))
    expect((await e2bDriver(cfg).probe("sbx1")).state).toBe("missing")
  })

  it("an unreachable control plane is inconclusive, not a box failure", async () => {
    getInfo.mockRejectedValue(new Error("fetch failed"))
    expect((await e2bDriver(cfg).probe("sbx1")).control).toBe("unreachable")
  })

  it("reports a provider timeout as inconclusive", async () => {
    vi.useFakeTimers()
    getInfo.mockReturnValue(new Promise(() => {}))
    const probe = e2bDriver({ ...cfg, probeTimeoutMs: 100 }).probe("sbx1")
    await vi.advanceTimersByTimeAsync(100)
    expect(await probe).toMatchObject({ control: "unreachable", detail: "getInfo timed out after 100 ms" })
    expect(connect).not.toHaveBeenCalled()
  })

  it("reconnects once after a command failure and reuses the new handle on the next probe", async () => {
    vi.useFakeTimers()
    const endAt = new Date(Date.now() + 60_000)
    const firstRun = vi.fn().mockRejectedValue(new Error("connection lost"))
    const nextRun = vi.fn().mockResolvedValue({ stdout: "health=1\nhold=0\n" })
    getInfo.mockResolvedValue({ state: "running", endAt })
    connect
      .mockResolvedValueOnce({ commands: { run: firstRun } })
      .mockResolvedValueOnce({ commands: { run: nextRun } })

    const driver = e2bDriver({ ...cfg, boxHoldPath: "-hold's file" })
    expect(await driver.probe("sbx1")).toMatchObject({ health: false, boxHold: true })
    expect(await driver.probe("sbx1")).toMatchObject({ health: false, boxHold: true })
    expect(connect.mock.calls).toEqual([
      ["sbx1", { timeoutMs: 60_000 }],
      ["sbx1", { timeoutMs: 60_000 }],
    ])
    expect(firstRun).toHaveBeenCalledTimes(1)
    expect(nextRun).toHaveBeenCalledTimes(2)
    expect(nextRun.mock.calls[0]?.[0]).toContain("find './-hold'\\''s file' -maxdepth 0")
  })
})

describe("e2bDriver.verifyBack", () => {
  it("stops polling when its recovery verification window expires", async () => {
    vi.useFakeTimers()
    getInfo.mockResolvedValue({ state: "paused", endAt: new Date() })
    const check = e2bDriver(cfg).verifyBack("sbx1")
    await vi.advanceTimersByTimeAsync(90_000)
    expect(await check).toEqual({ health: false, history: false })
    expect(getInfo).toHaveBeenCalledTimes(18)
    expect(connect).not.toHaveBeenCalled()
  })
})
