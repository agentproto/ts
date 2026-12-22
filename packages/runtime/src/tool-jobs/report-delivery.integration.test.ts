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

describe("report batcher over the real delivery port", () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  function setup() {
    const bus = createSessionEventBus()
    const desc = { status: "running", awaitingInput: true, awaitingQuestion: { text: "q", source: "structured" } as unknown }
    const enqueued: Array<{ id: string; message: unknown; opts: any }> = []
    const registry: DeliveryPortRegistry = {
      enqueuePrompt: async (id, message, opts) => void enqueued.push({ id, message, opts }),
      get: () => desc,
    }
    const port = createReportDeliveryPort(registry, bus)
    const batcher = createReportBatcher({ port, windowMs: 2_000 })
    const answer = (): void => {
      desc.awaitingInput = false
      desc.awaitingQuestion = undefined
      bus.emit({
        type: "session:awaiting-question-answered",
        sessionId: "s1",
        answer: "keep-going",
        question: { text: "q", source: "structured" },
        ts: new Date().toISOString(),
      } as never)
    }
    return { bus, desc, enqueued, batcher, answer }
  }

  it("holds the report while a question is pending and sends it once after the answer", async () => {
    const t = setup()
    t.batcher.add(job)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(t.enqueued).toEqual([])
    t.answer()
    await vi.advanceTimersByTimeAsync(0)
    expect(t.enqueued).toHaveLength(1)
    expect(t.enqueued[0]!.id).toBe("s1")
    expect(t.enqueued[0]!.opts).toMatchObject({ source: "tool-job:tj_0000000a", coalesceKey: "tool-job:s1", queue: true })
    // A later event does not resend.
    t.answer()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(t.enqueued).toHaveLength(1)
    t.batcher.dispose()
  })

  it("stays held when an event arrives but the question is still pending", async () => {
    const t = setup()
    t.batcher.add(job)
    await vi.advanceTimersByTimeAsync(2_500)
    t.bus.emit({ type: "session:turn-start", sessionId: "s1", ts: "2026-12-22T00:00:00.000Z" } as never)
    await vi.advanceTimersByTimeAsync(0)
    expect(t.enqueued).toEqual([])
    t.batcher.dispose()
  })
})
