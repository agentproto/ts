import { describe, expect, it } from "vitest"
import { assessLoss } from "../loss.js"

describe("assessLoss", () => {
  const known = 1_000_000_000_000
  it("names the lost period when the resumed disk is older than the last known write", () => {
    expect(assessLoss({ pausedByUs: true, restoredWriteAt: known - 180_000, knownWriteAt: known, since: known })).toEqual({ kind: "lost", from: known - 180_000, to: known })
  })
  it("ignores a skew within the tolerance", () => {
    expect(assessLoss({ pausedByUs: false, restoredWriteAt: known - 30_000, knownWriteAt: known, since: known })).toEqual({ kind: "none" })
  })
  it("a stamp wins over the pause outcome in both directions", () => {
    expect(assessLoss({ pausedByUs: false, restoredWriteAt: known, knownWriteAt: known, since: known })).toEqual({ kind: "none" })
    expect(assessLoss({ pausedByUs: true, restoredWriteAt: known - 600_000, knownWriteAt: known, since: known }).kind).toBe("lost")
  })
  it("without stamps: our own pause vouches for the disk, anything else is unsure since the last good measurement", () => {
    expect(assessLoss({ pausedByUs: true, since: known })).toEqual({ kind: "none" })
    expect(assessLoss({ pausedByUs: false, since: known })).toEqual({ kind: "unsure", since: known })
  })
  it("a stamp on one side only cannot prove anything", () => {
    expect(assessLoss({ pausedByUs: false, restoredWriteAt: known, since: known }).kind).toBe("unsure")
  })
})
