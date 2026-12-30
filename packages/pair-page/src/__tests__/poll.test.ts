import { describe, expect, it, vi } from "vitest"
import { createPoller } from "../lib/poll"

describe("createPoller", () => {
  it("clears the interval when stopped", () => {
    vi.useFakeTimers()
    try {
      const poller = createPoller(2_500)
      const tick = vi.fn()
      poller.start(tick)
      expect(poller.running).toBe(true)
      vi.advanceTimersByTime(5_000)
      expect(tick).toHaveBeenCalledTimes(2)
      poller.stop()
      expect(poller.running).toBe(false)
      vi.advanceTimersByTime(10_000)
      expect(tick).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it("starts only one interval at a time", () => {
    vi.useFakeTimers()
    try {
      const poller = createPoller(1_000)
      const tick = vi.fn()
      poller.start(tick)
      poller.start(tick)
      vi.advanceTimersByTime(2_000)
      expect(tick).toHaveBeenCalledTimes(2)
      poller.stop()
    } finally {
      vi.useRealTimers()
    }
  })
})
