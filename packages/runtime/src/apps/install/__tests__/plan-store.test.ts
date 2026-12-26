import { describe, expect, it } from "vitest"
import { createPlanStore } from "../plan-store.js"

describe("createPlanStore", () => {
  it("hands a plan back once", () => {
    const store = createPlanStore<string>()
    const token = store.issue("plan")
    expect(token).toMatch(/^[0-9a-f]{32}$/)
    expect(store.consume(token)).toBe("plan")
    expect(store.consume(token)).toBeUndefined()
    expect(store.consume("unknown")).toBeUndefined()
  })

  it("expires a token after 5 minutes", () => {
    let t = 1_000
    const store = createPlanStore<string>({ now: () => t })
    const live = store.issue("a")
    const stale = store.issue("b")
    t += 5 * 60_000 - 1
    expect(store.consume(live)).toBe("a")
    t += 2
    expect(store.consume(stale)).toBeUndefined()
  })

  it("keeps at most `max` plans, dropping the oldest", () => {
    const store = createPlanStore<number>({ max: 3 })
    const tokens = [1, 2, 3, 4].map(n => store.issue(n))
    expect(store.consume(tokens[0] as string)).toBeUndefined()
    expect(store.consume(tokens[3] as string)).toBe(4)
  })
})
