import { describe, expect, it } from "vitest"
import { MAX_CUE_WORDS, createCueLimiter, cueWords } from "../cue-limiter.js"

describe("cueWords", () => {
  it("counts words", () => {
    expect(cueWords("mm-hm, and then?")).toBe(3)
    expect(cueWords("")).toBe(0)
  })

  it("exposes the cue word ceiling", () => {
    expect(MAX_CUE_WORDS).toBe(8)
  })
})

describe("createCueLimiter", () => {
  it("enforces the minimum gap", () => {
    const limiter = createCueLimiter({ minGapMs: 20000, maxPerMinute: 3 })
    limiter.record("ok", 1000)
    expect(limiter.check(15000)).toBe("min-gap")
    expect(limiter.check(21000)).toBeNull()
  })

  it("enforces the per-minute ceiling", () => {
    const limiter = createCueLimiter({ minGapMs: 0, maxPerMinute: 2 })
    limiter.record("a", 1000)
    limiter.record("b", 2000)
    expect(limiter.check(3000)).toBe("max-per-minute")
    expect(limiter.check(62000)).toBeNull()
  })

  it("never allows the same phrase twice in a row", () => {
    const limiter = createCueLimiter()
    limiter.record("right", 1000)
    expect(limiter.allowed(["right", "okay"])).toEqual(["okay"])
  })

  it("falls back to the full list when only one phrase exists", () => {
    const limiter = createCueLimiter()
    limiter.record("right", 1000)
    expect(limiter.allowed(["right"])).toEqual(["right"])
  })

  it("undo forgets the last recorded cue", () => {
    const limiter = createCueLimiter()
    limiter.record("a", 1000)
    limiter.record("b", 2000)
    expect(limiter.count).toBe(2)
    expect(limiter.last).toBe("b")
    limiter.undo()
    expect(limiter.count).toBe(1)
    expect(limiter.last).toBe("a")
  })
})
