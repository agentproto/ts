/**
 * The CLI's throughput formatting, tested where it is decided rather than
 * through a daemon: a rate the daemon did not measure must read `n.d.` (or `-`
 * in a column), never `0`, and the same numbers must render the same way on
 * every surface that shows them.
 */
import { describe, expect, it } from "vitest"
import type { SessionSpeed } from "@agentproto/runtime"

import { describeSessionSpeed, formatTokensPerSec } from "../commands/_daemon-helpers.js"
import { speedSegment } from "../commands/usage.js"

describe("formatTokensPerSec", () => {
  it("prints one decimal, like the JSON the daemon serves", () => {
    expect(formatTokensPerSec(126.6)).toBe("126.6")
    expect(formatTokensPerSec(0)).toBe("0.0")
    expect(formatTokensPerSec(42)).toBe("42.0")
  })

  it("renders an unmeasured rate as `-`, never as 0", () => {
    expect(formatTokensPerSec(undefined)).toBe("-")
    expect(formatTokensPerSec(Number.NaN)).toBe("-")
    expect(formatTokensPerSec(Number.POSITIVE_INFINITY)).toBe("-")
  })
})

describe("describeSessionSpeed", () => {
  it("says so when a session's turns were never timed", () => {
    expect(describeSessionSpeed(undefined)).toBe(
      "not measured (this session's turns were never timed, or its adapter reported no tokens)",
    )
  })

  it("reads n.d. per category with its coverage, and the generating share", () => {
    const speed: SessionSpeed = {
      outputTokensPerSec: 45.6,
      textTokensPerSec: 52.3,
      textCoverage: 0.87,
      reasoningTokensPerSec: undefined,
      reasoningCoverage: 0.9,
      genShare: 0.31,
    }
    expect(describeSessionSpeed(speed)).toBe(
      "45.6 tok/s out · 52.3 tok/s text (87% covered) · n.d. reasoning (90% covered) · 31% of turn time generating",
    )
  })

  it("keeps a measured zero a zero and drops a coverage nobody measured", () => {
    expect(describeSessionSpeed({ outputTokensPerSec: 0, textTokensPerSec: 0 })).toBe(
      "0.0 tok/s out · 0.0 tok/s text · n.d. reasoning",
    )
  })
})

describe("speedSegment (usage rollup bucket lines)", () => {
  it("is empty for a bucket whose sessions were never timed", () => {
    expect(speedSegment(undefined)).toBe("")
  })

  it("appends the three rates with the coverage behind the two timed ones", () => {
    expect(
      speedSegment({
        outputTokensPerSec: 100,
        textTokensPerSec: 62.5,
        textCoverage: 1,
        reasoningTokensPerSec: 8,
        reasoningCoverage: 0.5,
      }),
    ).toBe(" · 100.0 out/s · 62.5 text/s (100% covered) · 8.0 reas/s (50% covered)")
  })

  it("reads n.d. for a rate the window could not measure", () => {
    expect(speedSegment({ outputTokensPerSec: 100 })).toBe(
      " · 100.0 out/s · n.d. text/s · n.d. reas/s",
    )
  })
})
