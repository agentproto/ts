import { describe, expect, it } from "vitest"
import { classifyDaytonaResponse } from "./daytona-credential-probe.js"

describe("classifyDaytonaResponse", () => {
  it("skips on a definitively dead key", () => {
    for (const status of [401, 402, 403]) {
      const r = classifyDaytonaResponse(status, "nope")
      expect(r.supported).toBe(false)
      expect(r.reason).toContain(`HTTP ${status}`)
    }
  })
  it("skips on quota exhaustion but not on a transient 429", () => {
    expect(classifyDaytonaResponse(429, "quota exceeded").supported).toBe(false)
    expect(classifyDaytonaResponse(429, "slow down").supported).toBe(true)
  })
  it("runs (and fails honestly) when in doubt", () => {
    expect(classifyDaytonaResponse(0, "ECONNRESET").supported).toBe(true)
    expect(classifyDaytonaResponse(500, "").supported).toBe(true)
    expect(classifyDaytonaResponse(200, "[]").supported).toBe(true)
  })
})
