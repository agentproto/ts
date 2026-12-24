import { afterEach, describe, expect, it, vi } from "vitest"
import { forgetRuledPermission, markRuledPermission, rulesWaitersOf, whenRulesRead } from "../approvals/call-gate/ruled-permissions.js"

describe("whenRulesRead", () => {
  afterEach(() => { vi.useRealTimers(); forgetRuledPermission("p1") })

  it("leaves nothing in the table once its net has fired", async () => {
    vi.useFakeTimers()
    markRuledPermission("p1", { state: "checking" })
    const wait = whenRulesRead("p1", 1000)
    expect(rulesWaitersOf("p1")).toBe(1)
    await vi.advanceTimersByTimeAsync(1000)
    await wait
    expect(rulesWaitersOf("p1")).toBe(0)
  })

  it("still wakes another wait on the same prompt after one net fired", async () => {
    vi.useFakeTimers()
    markRuledPermission("p1", { state: "checking" })
    const short = whenRulesRead("p1", 1000)
    let woken = false
    const long = whenRulesRead("p1", 100_000).then(() => { woken = true })
    await vi.advanceTimersByTimeAsync(1000)
    await short
    expect(rulesWaitersOf("p1")).toBe(1)
    expect(woken).toBe(false)
    markRuledPermission("p1", { state: "unknown" })
    await long
    expect(woken).toBe(true)
    expect(rulesWaitersOf("p1")).toBe(0)
  })
})
