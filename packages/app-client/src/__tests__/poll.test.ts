import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { poll } from "../poll.js"

function setVisibility(state: "visible" | "hidden"): void {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state })
  document.dispatchEvent(new Event("visibilitychange"))
}

describe("poll", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    setVisibility("visible")
  })
  afterEach(() => vi.useRealTimers())

  it("runs on the interval, after the previous run settles", async () => {
    const fn = vi.fn(async () => {})
    const stop = poll(fn, { intervalMs: 1000 })
    expect(fn).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1000)
    expect(fn).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(2000)
    expect(fn).toHaveBeenCalledTimes(3)
    stop()
    await vi.advanceTimersByTimeAsync(5000)
    expect(fn).toHaveBeenCalledTimes(3)
  })

  it("runs at once with immediate", async () => {
    const fn = vi.fn()
    const stop = poll(fn, { intervalMs: 1000, immediate: true })
    expect(fn).toHaveBeenCalledTimes(1)
    stop()
  })

  it("pauses while hidden and resumes with an immediate run", async () => {
    const fn = vi.fn()
    const stop = poll(fn, { intervalMs: 1000 })
    setVisibility("hidden")
    await vi.advanceTimersByTimeAsync(10_000)
    expect(fn).not.toHaveBeenCalled()
    setVisibility("visible")
    expect(fn).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(fn).toHaveBeenCalledTimes(2)
    stop()
  })

  it("keeps polling while hidden when pauseWhenHidden is false", async () => {
    const fn = vi.fn()
    const stop = poll(fn, { intervalMs: 1000, pauseWhenHidden: false })
    setVisibility("hidden")
    await vi.advanceTimersByTimeAsync(2000)
    expect(fn).toHaveBeenCalledTimes(2)
    stop()
  })

  it("stops on abort", async () => {
    const fn = vi.fn()
    const ac = new AbortController()
    poll(fn, { intervalMs: 1000, signal: ac.signal })
    ac.abort()
    await vi.advanceTimersByTimeAsync(5000)
    expect(fn).not.toHaveBeenCalled()
  })

  it("backs off on failures and resets on success", async () => {
    let fail = true
    const fn = vi.fn(async () => {
      if (fail) throw new Error("down")
    })
    const stop = poll(fn, { intervalMs: 1000, backoff: { factor: 2, maxMs: 3000 } })
    await vi.advanceTimersByTimeAsync(1000) // run 1 fails -> next 2000
    expect(fn).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1999)
    expect(fn).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1) // run 2 fails -> next capped 3000
    expect(fn).toHaveBeenCalledTimes(2)
    fail = false
    await vi.advanceTimersByTimeAsync(3000) // run 3 ok -> back to 1000
    expect(fn).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(1000)
    expect(fn).toHaveBeenCalledTimes(4)
    stop()
  })

  it("reads a function interval before each wait", async () => {
    let ms = 1000
    const fn = vi.fn(() => {
      ms = 500
    })
    const stop = poll(fn, { intervalMs: () => ms })
    await vi.advanceTimersByTimeAsync(1000)
    await vi.advanceTimersByTimeAsync(500)
    expect(fn).toHaveBeenCalledTimes(2)
    stop()
  })
})
