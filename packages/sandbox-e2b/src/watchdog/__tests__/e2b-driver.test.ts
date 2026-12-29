import { beforeEach, describe, expect, it, vi } from "vitest"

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
})
