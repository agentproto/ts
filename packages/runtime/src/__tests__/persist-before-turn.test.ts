import { describe, expect, it } from "vitest"
import { persistBeforeTurn } from "../sessions/persist-before-turn.js"

describe("persistBeforeTurn", () => {
  it("waits a running round out, then persists, so the caller's change is on disk", async () => {
    const order: string[] = []
    let running = true
    setTimeout(() => {
      running = false
      order.push("round-done")
    }, 10)

    await persistBeforeTurn({
      isPersisting: () => running,
      persist: async () => {
        order.push("persisted")
      },
    })

    expect(order).toEqual(["round-done", "persisted"])
  })

  it("persists at once when nothing is writing", async () => {
    let calls = 0
    await persistBeforeTurn({
      isPersisting: () => false,
      persist: async () => {
        calls += 1
      },
    })
    expect(calls).toBe(1)
  })

  it("carries the persist failure to the caller", async () => {
    await expect(
      persistBeforeTurn({
        isPersisting: () => false,
        persist: async () => {
          throw new Error("disk full")
        },
      })
    ).rejects.toThrow("disk full")
  })
})
