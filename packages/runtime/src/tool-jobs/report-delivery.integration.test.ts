import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createSessionEventBus } from "../sessions/event-bus.js"
import { createReportDeliveryPort, type DeliveryPortRegistry } from "./delivery-port.js"
import { createReportBatcher } from "./report.js"
import type { ToolJob } from "./types.js"

const job: ToolJob = {
  id: "tj_0000000a",
  status: "done",
  callerSessionId: "s1",
  tool: "mcp_imported_call",
  targetId: "agentproto/mcp_imported_call",
  startedAt: "2026-12-22T00:00:00.000Z",
  detachedAt: "2026-12-22T00:00:15.000Z",
  endedAt: "2026-12-22T00:03:12.000Z",
  result: { ok: true },
}

/**
 * The real sessions ordering: the event is emitted FIRST and the question
 * flags are cleared AFTER it (turn-start), or after an awaited handler
 * (structured answer, `sessions.ts` answerStructuredQuestion).
 */
describe("report batcher over the real delivery port", () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  function setup(opts: { holdRecheckMs?: number } = {}) {
    const bus = createSessionEventBus()
    const desc: { status: string; awaitingInput?: boolean; awaitingQuestion?: unknown } = {
      status: "running",
      awaitingInput: true,
      awaitingQuestion: { text: "q", source: "structured" },
    }
    const enqueued: Array<{ id: string; message: unknown; opts: any }> = []
    const registry: DeliveryPortRegistry = {
      enqueuePrompt: async (id, message, o) => void enqueued.push({ id, message, opts: o }),
      get: () => desc,
    }
    const port = createReportDeliveryPort(registry, bus)
    const batcher = createReportBatcher({ port, windowMs: 2_000, ...opts })
    const clear = (): void => {
      desc.awaitingInput = false
      desc.awaitingQuestion = undefined
    }
    return { bus, desc, enqueued, batcher, clear }
  }

  it("a structured answer: event first, flags cleared after an awaited handler", async () => {
    const t = setup()
    t.batcher.add(job)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(t.enqueued).toEqual([])
    t.bus.emit({
      type: "session:awaiting-question-answered",
      sessionId: "s1",
      answer: "keep-going",
      question: { text: "q", source: "structured" },
      ts: "2026-12-22T00:00:00.000Z",
    } as never)
    // The handler clears the flags only after an await.
    await Promise.resolve()
    await Promise.resolve()
    t.clear()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(t.enqueued).toHaveLength(1)
    expect(t.enqueued[0]!.opts).toMatchObject({ source: "tool-job:tj_0000000a", coalesceKey: "tool-job:s1", queue: true })
    await vi.advanceTimersByTimeAsync(20_000)
    expect(t.enqueued).toHaveLength(1)
    t.batcher.dispose()
  })

  it("a normal turn-start: event first, flags cleared synchronously after it", async () => {
    const t = setup()
    t.batcher.add(job)
    await vi.advanceTimersByTimeAsync(5_000)
    t.bus.emit({ type: "session:turn-start", sessionId: "s1", ts: "2026-12-22T00:00:00.000Z" } as never)
    t.clear()
    await vi.advanceTimersByTimeAsync(100)
    expect(t.enqueued).toHaveLength(1)
    t.batcher.dispose()
  })

  it("stays held while the question is still pending after an event", async () => {
    const t = setup()
    t.batcher.add(job)
    await vi.advanceTimersByTimeAsync(2_500)
    t.bus.emit({ type: "session:turn-start", sessionId: "s1", ts: "2026-12-22T00:00:00.000Z" } as never)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(t.enqueued).toEqual([])
    t.batcher.dispose()
  })

  it("backstop: a held report is delivered even if no event ever arrives", async () => {
    const t = setup({ holdRecheckMs: 1_000 })
    t.batcher.add(job)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(t.enqueued).toEqual([])
    t.clear()
    await vi.advanceTimersByTimeAsync(1_500)
    expect(t.enqueued).toHaveLength(1)
    t.batcher.dispose()
  })

  it("flushes from the 50/250 ms retry, not the 5 s backstop, when the flags clear late", async () => {
    const t = setup({ holdRecheckMs: 5_000 })
    t.batcher.add(job)
    await vi.advanceTimersByTimeAsync(2_500)
    t.bus.emit({ type: "session:turn-start", sessionId: "s1", ts: "2026-12-22T00:00:00.000Z" } as never)
    // The 0 ms re-read still sees the question.
    await vi.advanceTimersByTimeAsync(10)
    expect(t.enqueued).toEqual([])
    await vi.advanceTimersByTimeAsync(90)
    t.clear()
    await vi.advanceTimersByTimeAsync(400)
    expect(t.enqueued).toHaveLength(1)
    t.batcher.dispose()
  })
})
