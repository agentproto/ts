import { describe, expect, it } from "vitest"
import { createCircuitBreaker } from "../health.js"
import type { JudgeAnswer } from "../judge.js"

const unavailable = (): JudgeAnswer => ({ status: "abstained", reason: "unavailable", latencyMs: 1 })
const answered = (): JudgeAnswer => ({
  status: "answered",
  probabilities: { a: 1, b: 0 },
  calibration: "native",
  latencyMs: 1,
})

describe("createCircuitBreaker", () => {
  it("three consecutive unavailable answers open the circuit; gate is open", () => {
    const breaker = createCircuitBreaker({ now: () => 1000 })
    expect(breaker.gate("j")).toBe("closed")
    breaker.record("j", unavailable())
    breaker.record("j", unavailable())
    expect(breaker.state("j")).toEqual({ open: false, consecutiveUnavailable: 2 })
    breaker.record("j", unavailable())
    expect(breaker.state("j")).toEqual({ open: true, openedAt: 1000, consecutiveUnavailable: 3 })
    expect(breaker.gate("j")).toBe("open")
  })

  it("after the cooldown gate stays closed until a real answer resets the counter", () => {
    let t = 1000
    const breaker = createCircuitBreaker({ now: () => t })
    for (let i = 0; i < 3; i++) breaker.record("j", unavailable())
    expect(breaker.gate("j")).toBe("open")
    t += 60_000
    expect(breaker.gate("j")).toBe("closed")
    breaker.record("j", answered())
    expect(breaker.state("j")).toEqual({ open: false, consecutiveUnavailable: 0 })
    expect(breaker.gate("j")).toBe("closed")
  })

  it("gate stays closed after the cooldown without latching a probe, and a failed probe reopens at the new time", () => {
    let t = 1000
    const breaker = createCircuitBreaker({ now: () => t })
    for (let i = 0; i < 3; i++) breaker.record("j", unavailable())
    t += 60_000
    expect(breaker.gate("j")).toBe("closed")
    expect(breaker.gate("j")).toBe("closed")
    expect(breaker.gate("j")).toBe("closed")
    breaker.record("j", unavailable())
    expect(breaker.gate("j")).toBe("open")
    expect(breaker.state("j")).toMatchObject({ open: true, openedAt: t })
    t += 60_000
    expect(breaker.gate("j")).toBe("closed")
    breaker.record("j", answered())
    expect(breaker.state("j")).toEqual({ open: false, consecutiveUnavailable: 0 })
    expect(breaker.gate("j")).toBe("closed")
  })

  it("a failed probe reopens the circuit", () => {
    let t = 1000
    const breaker = createCircuitBreaker({ now: () => t })
    for (let i = 0; i < 3; i++) breaker.record("j", unavailable())
    t += 60_000
    expect(breaker.gate("j")).toBe("closed")
    breaker.record("j", unavailable())
    expect(breaker.state("j")).toMatchObject({ open: true, openedAt: t, consecutiveUnavailable: 4 })
    expect(breaker.gate("j")).toBe("open")
  })

  it("configuration-error opens immediately, stays open after the cooldown, and reset closes it", () => {
    let t = 1000
    const breaker = createCircuitBreaker({ now: () => t })
    breaker.record("j", { status: "abstained", reason: "configuration-error", latencyMs: 1 })
    expect(breaker.state("j")).toMatchObject({ open: true, openedAt: 1000 })
    expect(breaker.gate("j")).toBe("open")
    t += 60_000 * 10
    expect(breaker.gate("j")).toBe("open")
    breaker.reset("j")
    expect(breaker.state("j")).toEqual({ open: false, consecutiveUnavailable: 0 })
    expect(breaker.gate("j")).toBe("closed")
  })

  it("a real answer resets a closed streak", () => {
    const breaker = createCircuitBreaker()
    breaker.record("j", unavailable())
    breaker.record("j", unavailable())
    breaker.record("j", answered())
    expect(breaker.state("j")).toEqual({ open: false, consecutiveUnavailable: 0 })
  })

  it("an invalid-output abstention leaves a healthy circuit unchanged", () => {
    const breaker = createCircuitBreaker()
    breaker.record("j", { status: "abstained", reason: "invalid-output", latencyMs: 1 })
    expect(breaker.state("j")).toEqual({ open: false, consecutiveUnavailable: 0 })
  })

  it("an invalid-output abstention does not close an open circuit after the cooldown", () => {
    let t = 1000
    const breaker = createCircuitBreaker({ now: () => t })
    for (let i = 0; i < 3; i++) breaker.record("j", unavailable())
    t += 60_000
    expect(breaker.gate("j")).toBe("closed")
    breaker.record("j", { status: "abstained", reason: "invalid-output", latencyMs: 1 })
    expect(breaker.state("j")).toMatchObject({ open: true, openedAt: 1000, consecutiveUnavailable: 3 })
  })
})
