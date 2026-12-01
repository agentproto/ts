import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createLogicalTurnEnd } from "../logical-turn-end.js"

const QUIET = 250

function makeHandle() {
  const ends: number[] = []
  const handle = createLogicalTurnEnd({ quietMs: QUIET, onTurnEnd: () => void ends.push(ends.length) })
  return { handle, ends }
}

describe("createLogicalTurnEnd", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it("fires once per opened turn", () => {
    const { handle, ends } = makeHandle()
    handle.activity()
    vi.advanceTimersByTime(QUIET - 1)
    expect(ends).toEqual([])
    vi.advanceTimersByTime(1)
    expect(ends).toHaveLength(1)
    vi.advanceTimersByTime(QUIET * 3)
    expect(ends).toHaveLength(1)
    handle.close()
  })

  it("re-arms the window on every activity", () => {
    const { handle, ends } = makeHandle()
    handle.activity()
    for (let i = 0; i < 5; i++) {
      vi.advanceTimersByTime(QUIET - 1)
      expect(ends).toEqual([])
      handle.activity()
    }
    vi.advanceTimersByTime(QUIET)
    expect(ends).toHaveLength(1)
    handle.close()
  })

  it("a second turn after a first end fires again", () => {
    const { handle, ends } = makeHandle()
    handle.activity()
    vi.advanceTimersByTime(QUIET)
    handle.activity()
    vi.advanceTimersByTime(QUIET)
    expect(ends).toHaveLength(2)
    handle.close()
  })

  it("cancel closes the open turn without firing", () => {
    const { handle, ends } = makeHandle()
    handle.activity()
    vi.advanceTimersByTime(QUIET - 1)
    handle.cancel()
    vi.advanceTimersByTime(QUIET * 3)
    expect(ends).toEqual([])
    handle.close()
  })

  it("after a cancel the next activity opens a fresh turn", () => {
    const { handle, ends } = makeHandle()
    handle.activity()
    handle.cancel()
    handle.activity()
    vi.advanceTimersByTime(QUIET)
    expect(ends).toHaveLength(1)
    handle.close()
  })

  it("close never fires and clears a pending window", () => {
    const { handle, ends } = makeHandle()
    handle.activity()
    vi.advanceTimersByTime(QUIET - 1)
    handle.close()
    vi.advanceTimersByTime(QUIET * 3)
    expect(ends).toEqual([])
  })

  it("activity after close is ignored", () => {
    const { handle, ends } = makeHandle()
    handle.close()
    handle.activity()
    vi.advanceTimersByTime(QUIET * 3)
    expect(ends).toEqual([])
  })

  it("never fires without an opened turn", () => {
    const { handle, ends } = makeHandle()
    vi.advanceTimersByTime(QUIET * 3)
    expect(ends).toEqual([])
    handle.close()
  })
})
