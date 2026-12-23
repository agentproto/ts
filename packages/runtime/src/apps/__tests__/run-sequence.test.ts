import { afterEach, describe, expect, it, vi } from "vitest"

import { runSequentially, sequenceEnd, waitForSessionTerminal } from "../run-sequence.js"

afterEach(() => vi.useRealTimers())

describe("waitForSessionTerminal", () => {
  it("polls every 2 s and caps at 60 polls", async () => {
    vi.useFakeTimers()
    const get = vi.fn(() => ({ status: "running" }))
    const p = waitForSessionTerminal({ get }, "s1")
    await vi.advanceTimersByTimeAsync(60 * 2_000)
    await p
    expect(get).toHaveBeenCalledTimes(60)
  })

  it("returns as soon as the session is terminal or gone", async () => {
    expect(await waitForSessionTerminal({ get: () => ({ status: "exited" }) }, "s1")).toBeUndefined()
    expect(await waitForSessionTerminal({ get: () => undefined }, "s1")).toBeUndefined()
  })

  it("an abort ends the sleep at once and clears its timer", async () => {
    vi.useFakeTimers()
    const ctl = new AbortController()
    const p = waitForSessionTerminal({ get: () => ({ status: "running" }) }, "s1", ctl.signal)
    await vi.advanceTimersByTimeAsync(500)
    ctl.abort()
    await p
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe("runSequentially", () => {
  it("an abort during a wait spawns no further agent", async () => {
    const ctl = new AbortController()
    const spawned: string[] = []
    const sessions: Array<{ agentId: string; sessionId: string }> = []
    const out = await runSequentially({
      sequence: ["a", "b"],
      sessions,
      signal: ctl.signal,
      spawnOne: async agentId => {
        spawned.push(agentId)
        return { agentId, sessionId: `s_${agentId}` }
      },
      waitForTerminal: () => new Promise<void>(() => ctl.abort()),
    })
    expect(out).toEqual({ aborted: true })
    expect(spawned).toEqual(["a"])
    expect(sessions).toEqual([{ agentId: "a", sessionId: "s_a" }])
  })

  it("without a signal it runs every agent", async () => {
    const sessions: Array<{ agentId: string; sessionId: string }> = []
    const out = await runSequentially({
      sequence: ["a", "b"],
      sessions,
      spawnOne: async agentId => ({ agentId, sessionId: `s_${agentId}` }),
      waitForTerminal: async () => {},
    })
    expect(out).toEqual({ aborted: false })
    expect(sessions).toHaveLength(2)
  })
})

describe("runSequentially: a waiter that rejects after the abort", () => {
  it("raises no unhandled rejection when the signal was already aborted", async () => {
    const seen: unknown[] = []
    const onRejection = (e: unknown): void => void seen.push(e)
    process.on("unhandledRejection", onRejection)
    try {
      const ctl = new AbortController()
      const out = await runSequentially({
        sequence: ["a", "b"],
        sessions: [],
        signal: ctl.signal,
        spawnOne: async agentId => {
          ctl.abort() // the abort lands while the agent is spawning
          return { agentId, sessionId: `s_${agentId}` }
        },
        waitForTerminal: () => Promise.reject(new Error("poll failed")),
      })
      expect(out).toEqual({ aborted: true })
      await new Promise<void>(r => setImmediate(r))
      await new Promise<void>(r => setImmediate(r))
      expect(seen).toEqual([])
    } finally {
      process.off("unhandledRejection", onRejection)
    }
  })
})

describe("sequenceEnd", () => {
  it("keeps today's outcomes and adds cancelled", () => {
    expect(sequenceEnd([], false, 2, 2)).toEqual({ status: "succeeded" })
    expect(sequenceEnd([{ agentId: "a", error: "x" }], false, 1, 2)).toEqual({ status: "failed", error: "a: x" })
    expect(sequenceEnd([], true, 1, 2)).toEqual({ status: "cancelled", error: "sequence cancelled after 1 of 2 agents were spawned" })
  })
})
