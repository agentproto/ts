import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const { SandboxNotFoundError, getInfo, connect, pause } = vi.hoisted(() => ({
  SandboxNotFoundError: class SandboxNotFoundError extends Error {},
  getInfo: vi.fn(),
  connect: vi.fn(),
  pause: vi.fn(),
}))
vi.mock("e2b", () => ({ Sandbox: { getInfo, connect, pause }, SandboxNotFoundError }))

import { e2bDriver } from "../e2b-driver.js"

const cfg = { healthCommand: "true", historyCommand: "true", boxHoldPath: "/tmp/hold", resumeTimeoutMs: 1000 }

beforeEach(() => {
  getInfo.mockReset()
  connect.mockReset()
  pause.mockReset()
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

describe("e2bDriver.recover", () => {
  const fastCfg = { ...cfg, startupCommand: "start", pauseRetryDelayMs: 10 }
  const box = () => ({ commands: { run: vi.fn().mockResolvedValue({ stdout: "" }) } })

  it("retries a refused pause a bounded number of times, then resumes from OUR pause", async () => {
    pause.mockRejectedValueOnce(new Error("500: Error pausing sandbox")).mockResolvedValueOnce(true)
    getInfo.mockResolvedValue({ state: "running", endAt: new Date() })
    connect.mockResolvedValue(box())
    const r = await e2bDriver(fastCfg).recover("sbx1", "running")
    expect(pause).toHaveBeenCalledTimes(2)
    expect(r).toMatchObject({ ok: true, pausedByUs: true })
    expect(r.steps.map(s => `${s.name}:${s.ok}`)).toEqual(["pause:false", "pause:true", "cold resume:true", "startup script:true"])
    expect(connect).toHaveBeenCalledWith("sbx1", { timeoutMs: 1000, onResume: "reboot" })
  })

  it("gives up after the bound and NEVER resumes from an old disk on its own", async () => {
    pause.mockRejectedValue(new Error("500"))
    getInfo.mockResolvedValue({ state: "running", endAt: new Date() })
    const r = await e2bDriver({ ...fastCfg, pauseAttempts: 3 }).recover("sbx1", "running")
    expect(pause).toHaveBeenCalledTimes(3)
    expect(r.ok).toBe(false)
    expect(connect).not.toHaveBeenCalled()
  })

  it("if the provider paused the box by itself meanwhile, it resumes it but does not vouch for the disk", async () => {
    pause.mockRejectedValue(new Error("500"))
    getInfo.mockResolvedValue({ state: "paused", endAt: new Date() })
    connect.mockResolvedValue(box())
    const r = await e2bDriver(fastCfg).recover("sbx1", "running")
    expect(pause).toHaveBeenCalledTimes(1)
    expect(r).toMatchObject({ ok: true, pausedByUs: false })
    expect(connect).toHaveBeenCalledTimes(1)
  })

  it("reports touched=false when every pause is refused, touched=true once the box was paused or resumed", async () => {
    pause.mockRejectedValue(new Error("500"))
    getInfo.mockResolvedValue({ state: "running", endAt: new Date() })
    expect(await e2bDriver({ ...fastCfg, pauseAttempts: 2 }).recover("sbx1", "running")).toMatchObject({ ok: false, touched: false })
    pause.mockReset()
    pause.mockResolvedValue(true)
    connect.mockRejectedValue(new Error("resume refused"))
    expect(await e2bDriver(fastCfg).recover("sbx1", "running")).toMatchObject({ ok: false, touched: true })
  })

  it("a box that is already paused is only resumed (no pause call), not vouched for", async () => {
    connect.mockResolvedValue(box())
    const r = await e2bDriver(fastCfg).recover("sbx1", "paused")
    expect(pause).not.toHaveBeenCalled()
    expect(r).toMatchObject({ ok: true, pausedByUs: false })
  })
})

describe("e2bDriver stamp command", () => {
  it("probe reports the newest write of a healthy box and the command is run in a subshell", async () => {
    const run = vi.fn().mockResolvedValue({ stdout: "health=0\nwrite=1798545000\n" })
    getInfo.mockResolvedValue({ state: "running", endAt: new Date(Date.now() + 60_000) })
    connect.mockResolvedValue({ commands: { run } })
    const p = await e2bDriver({ healthCommand: "true", historyCommand: "true", resumeTimeoutMs: 1000, stampCommand: "stat -c %Y /data/history" }).probe("sbx1")
    expect(p).toMatchObject({ health: true, lastWriteAt: 1_798_545_000_000 })
    expect(run.mock.calls[0]?.[0]).toContain("echo write=$( ( stat -c %Y /data/history ) 2>/dev/null | tail -n 1 )")
  })

  it("an unhealthy probe carries a machine-readable reason, not only English text", async () => {
    const run = vi.fn().mockResolvedValue({ stdout: "health=1\n" })
    getInfo.mockResolvedValue({ state: "running", endAt: new Date(Date.now() + 60_000) })
    connect.mockResolvedValue({ commands: { run } })
    expect(await e2bDriver({ healthCommand: "true", historyCommand: "true", resumeTimeoutMs: 1000 }).probe("sbx1")).toMatchObject({ health: false, reason: "health-failing" })
  })

  it("verifyBack returns the newest write of the disk that came back", async () => {
    const run = vi.fn().mockResolvedValueOnce({ stdout: "" }).mockResolvedValueOnce({ stdout: "" }).mockResolvedValueOnce({ stdout: "1798544655\n" })
    getInfo.mockResolvedValue({ state: "running", endAt: new Date(Date.now() + 60_000) })
    connect.mockResolvedValue({ commands: { run } })
    expect(await e2bDriver({ ...cfg, stampCommand: "stamp" }).verifyBack("sbx1")).toEqual({ health: true, history: true, lastWriteAt: 1_798_544_655_000 })
  })
})
