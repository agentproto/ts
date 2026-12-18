import { describe, expect, it } from "vitest"
import { witnessStatus } from "../witness.js"

const OPTS = { silentAfterMs: 5_000, now: 10_000 }

describe("witnessStatus", () => {
  it("is silent when attempts were counted but nothing was evaluated", () => {
    expect(
      witnessStatus({ attempts: 3, evaluated: 0, lastVerdictAt: 9_999 }, OPTS),
    ).toBe("silent")
  })

  it("is ok after a recent verdict", () => {
    expect(
      witnessStatus({ attempts: 3, evaluated: 2, lastVerdictAt: 8_000 }, OPTS),
    ).toBe("ok")
  })

  it("is silent when nothing was evaluated, even with no attempts and a recent verdict", () => {
    expect(
      witnessStatus({ attempts: 0, evaluated: 0, lastVerdictAt: 9_999 }, OPTS),
    ).toBe("silent")
  })

  it("is silent when verdicts were evaluated but no time was reported", () => {
    expect(witnessStatus({ attempts: 3, evaluated: 2 }, OPTS)).toBe("silent")
  })

  it("is observe-only when the seam has no counting site", () => {
    expect(witnessStatus(undefined, OPTS)).toBe("observe-only")
  })

  it("is silent once the last verdict is past the age limit", () => {
    expect(
      witnessStatus({ attempts: 3, evaluated: 2, lastVerdictAt: 4_999 }, OPTS),
    ).toBe("silent")
  })
})
