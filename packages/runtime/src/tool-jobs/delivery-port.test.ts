import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { QueuedPrompt } from "../sessions/prompt-queue.js"
import { createReportDeliveryPort, type DeliveryPortRegistry } from "./delivery-port.js"

function setup(initial: { status?: string; awaitingInput?: boolean; awaitingQuestion?: unknown } | undefined) {
  const calls: Array<{ id: string; message: unknown; opts: any }> = []
  const state = { desc: initial }
  const registry: DeliveryPortRegistry = {
    enqueuePrompt: async (id, message, opts) => void calls.push({ id, message, opts }),
    get: () => state.desc,
  }
  let handler: ((ev: any) => void) | undefined
  const events = { onAny: (h: (ev: any) => void) => ((handler = h), () => (handler = undefined)) }
  return { calls, state, port: createReportDeliveryPort(registry, events), emit: (ev: any) => handler?.(ev), isSub: () => !!handler }
}

describe("createReportDeliveryPort", () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it("deliver queues with source, coalesceKey and a concatenating merge", async () => {
    const { calls, port } = setup({ status: "running" })
    await port.deliver("s1", "new", {
      source: "tool-job:tj_00000002",
      coalesceKey: "tool-job:s1",
      queue: true,
      merge: (a, b) => `${a ?? ""}\n\n${b}`,
    })
    const c = calls[0]!
    expect(c.id).toBe("s1")
    expect(c.message).toBe("new")
    expect(c.opts).toMatchObject({ source: "tool-job:tj_00000002", coalesceKey: "tool-job:s1", queue: true })
    expect(c.opts.merge({ message: "old" } as QueuedPrompt)).toEqual({ message: "old\n\nnew", digest: { entries: [], omitted: 0 } })
    expect(c.opts.merge({ message: { type: "x" } } as unknown as QueuedPrompt).message).toBe("\n\nnew")
  })

  it("tracks a pending question and notifies when it resolves", async () => {
    const t = setup({ status: "running", awaitingInput: true, awaitingQuestion: { text: "q" } })
    const seen: string[] = []
    const off = t.port.onQuestionResolved(id => seen.push(id))
    expect(t.port.hasPendingQuestion("s1")).toBe(true)
    // An unrelated event while the question is still pending does nothing.
    t.emit({ type: "session:turn-end", sessionId: "s1" })
    t.emit({ type: "session:awaiting-input-flagged", sessionId: "s1", awaitingInput: true })
    await vi.advanceTimersByTimeAsync(5)
    expect(seen).toEqual([])
    t.state.desc = { status: "running", awaitingInput: false }
    t.emit({ type: "session:awaiting-question-answered", sessionId: "s1" })
    await vi.advanceTimersByTimeAsync(5)
    expect(t.port.hasPendingQuestion("s1")).toBe(false)
    expect(seen).toEqual(["s1"])
    off()
    expect(t.isSub()).toBe(false)
  })

  it("a dead or unknown session has no pending question", () => {
    expect(setup({ status: "killed", awaitingInput: true, awaitingQuestion: {} }).port.hasPendingQuestion("s1")).toBe(false)
    expect(setup(undefined).port.hasPendingQuestion("s1")).toBe(false)
  })

  it("coalesces events into one re-check chain and notifies once", async () => {
    const t = setup({ status: "running", awaitingInput: true, awaitingQuestion: { text: "q" } })
    const seen: string[] = []
    t.port.onQuestionResolved(id => seen.push(id))
    t.emit({ type: "session:turn-start", sessionId: "s1" })
    t.emit({ type: "session:turn-start", sessionId: "s1" })
    t.emit({ type: "session:awaiting-question-answered", sessionId: "s1" })
    await vi.advanceTimersByTimeAsync(10)
    t.state.desc = { status: "running", awaitingInput: false }
    await vi.advanceTimersByTimeAsync(2_000)
    expect(seen).toEqual(["s1"])
    // The chain ended: a later resolution notifies again.
    t.emit({ type: "session:turn-start", sessionId: "s1" })
    await vi.advanceTimersByTimeAsync(10)
    expect(seen).toEqual(["s1", "s1"])
  })
})
