import { describe, expect, it } from "vitest"
import { wilsonUpper95 } from "../report.js"

describe("wilsonUpper95", () => {
  it("matches the published bound for 0 successes out of 20", () => {
    expect(wilsonUpper95(0, 20)).toBeCloseTo(0.1611251581, 10)
  })

  it("matches the published bound for 3 successes out of 30", () => {
    expect(wilsonUpper95(3, 30)).toBeCloseTo(0.2562108258, 10)
  })

  it("is 0 without a trial and 1 when every trial succeeds", () => {
    expect(wilsonUpper95(0, 0)).toBe(0)
    expect(wilsonUpper95(1, 1)).toBe(1)
  })
})
