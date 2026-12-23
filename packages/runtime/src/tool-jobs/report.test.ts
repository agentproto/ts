import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { buildReportBlock, buildReportText, createReportBatcher, formatDuration, mergeReportText } from "./report.js"
import type { ReportDeliverOptions, ReportDeliveryPort, ToolJob } from "./types.js"

const job = (o: Partial<ToolJob> = {}): ToolJob => ({
  id: "tj_9f3a1c2e",
  status: "done",
  callerSessionId: "s1",
  tool: "mcp_imported_call",
  targetId: "agentproto/mcp_imported_call",
  startedAt: "2026-12-22T10:04:11.000Z",
  endedAt: "2026-12-22T10:07:23.000Z",
  result: "hello",
  label: 'alias "crm", tool "export_contacts"',
  ...o,
})

describe("buildReportBlock", () => {
  it("completed: header, duration, result, tool_job_get hint", () => {
    expect(buildReportBlock(job())).toBe(
      [
        '[tool job tj_9f3a1c2e completed] mcp_imported_call (alias "crm", tool "export_contacts"), 3 min 12 s.',
        "Result:",
        "hello",
        'Full result: tool_job_get {"jobId":"tj_9f3a1c2e"}',
      ].join("\n"),
    )
  })

  it("keeps the first 2 000 characters of a long result", () => {
    const text = buildReportBlock(job({ result: "x".repeat(5_000) }))
    expect(text).toContain("Result (first 2 000 characters):")
    expect(text).toContain("x".repeat(2_000))
    expect(text).not.toContain("x".repeat(2_001))
  })

  it("shows the joined text parts of an MCP tool result, not escaped JSON", () => {
    const result = { content: [{ type: "text", text: 'line "one"' }, { type: "image", data: "x" }, { type: "text", text: "line two" }] }
    const block = buildReportBlock(job({ result }))
    expect(block).toContain('Result:\nline "one"\nline two')
    expect(block).not.toContain("\\\"")
    expect(block).toContain("[tool job tj_9f3a1c2e completed]")
  })

  it("an MCP result with isError stays done but reads as completed with an error", () => {
    const block = buildReportBlock(job({ result: { content: [{ type: "text", text: "no such file" }], isError: true } }))
    expect(block).toContain("[tool job tj_9f3a1c2e completed with an error]")
    expect(block).toContain("Error result:\nno such file")
  })

  it("isError with only non-text content still reads completed with an error", () => {
    const block = buildReportBlock(job({ result: { content: [{ type: "image", data: "x" }], isError: true } }))
    expect(block).toContain("[tool job tj_9f3a1c2e completed with an error]")
    expect(block).toContain("Error result:")
  })

  it("falls back to JSON for a content array without text", () => {
    expect(buildReportBlock(job({ result: { content: [{ type: "image", data: "x" }] } }))).toContain('"type":"image"')
  })

  it("serializes an object result", () => {
    expect(buildReportBlock(job({ result: { a: 1 } }))).toContain('{"a":1}')
  })

  it("failed, cancelled, timed out and host restart", () => {
    expect(buildReportBlock(job({ status: "failed", error: "kaput", result: undefined }))).toContain("[tool job tj_9f3a1c2e failed]")
    expect(buildReportBlock(job({ status: "failed", error: "kaput" }))).toContain("Error: kaput")
    expect(buildReportBlock(job({ status: "cancelled", error: "stop" }))).toContain("[tool job tj_9f3a1c2e cancelled]")
    expect(buildReportBlock(job({ status: "timed-out", error: "late" }))).toContain("[tool job tj_9f3a1c2e timed out]")
    expect(buildReportBlock(job({ status: "failed", failureReason: "host-restart", error: undefined }))).toContain("the daemon restarted")
  })

  it("formats durations", () => {
    expect(formatDuration(12_000)).toBe("12 s")
    expect(formatDuration(192_000)).toBe("3 min 12 s")
    expect(formatDuration(3_720_000)).toBe("1 h 02 min")
  })

  it("merge keeps both blocks once", () => {
    const a = buildReportText([job({ id: "tj_00000001" })])
    const b = buildReportText([job({ id: "tj_00000002" })])
    expect(mergeReportText(undefined, b)).toBe(b)
    expect(mergeReportText(a, b)).toBe(`${a}\n\n${b}`)
    expect(mergeReportText(`${a}\n\n${b}`, b)).toBe(`${a}\n\n${b}`)
  })
})

describe("report block: UI and truncation notes", () => {
  it("says a UI resource is available through tool_job_get", () => {
    const text = buildReportBlock({
      id: "tj_00000009", status: "done", callerSessionId: "s", tool: "mcp_imported_call", targetId: "agentproto/mcp_imported_call",
      startedAt: new Date().toISOString(), result: { content: [{ type: "text", text: "ok" }], _meta: { ui: { resourceUri: "ui://x" } } },
    })
    expect(text).toContain("UI resource")
    expect(text).toContain("tool_job_get")
  })
  it("a cut result that was an error still reports as an error", () => {
    const text = buildReportBlock(job({ result: { isError: true, truncated: true, content: [{ type: "text", text: "boom" }] }, resultTruncated: true }))
    expect(text).toContain("completed with an error")
  })
  it("says a truncated stored result was cut", () => {
    const text = buildReportBlock({
      id: "tj_0000000a", status: "done", callerSessionId: "s", tool: "t", targetId: "agentproto/t",
      startedAt: new Date().toISOString(), result: { truncated: true }, resultTruncated: true,
    })
    expect(text).toContain("was cut")
  })
})

describe("report batcher", () => {
  interface Call {
    sessionId: string
    text: string
    opts: ReportDeliverOptions
  }
  let calls: Call[]
  let pending: Set<string>
  let resolvedListeners: Array<(id: string) => void>
  let port: ReportDeliveryPort
  beforeEach(() => {
    vi.useFakeTimers()
    calls = []
    pending = new Set()
    resolvedListeners = []
    port = {
      deliver: async (sessionId, text, opts) => {
        calls.push({ sessionId, text, opts })
      },
      hasPendingQuestion: id => pending.has(id),
      onQuestionResolved: l => {
        resolvedListeners.push(l)
        return () => {
          resolvedListeners = resolvedListeners.filter(x => x !== l)
        }
      },
    }
  })
  afterEach(() => vi.useRealTimers())

  it("two jobs of one session inside the window produce one delivery with the port options", async () => {
    const b = createReportBatcher({ port })
    b.add(job({ id: "tj_00000001" }))
    await vi.advanceTimersByTimeAsync(1_500)
    b.add(job({ id: "tj_00000002" }))
    await vi.advanceTimersByTimeAsync(400)
    expect(calls).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(200)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.text).toContain("tj_00000001")
    expect(calls[0]!.text).toContain("tj_00000002")
    expect(calls[0]!.opts).toMatchObject({ source: "tool-job:tj_00000002", coalesceKey: "tool-job:s1", queue: true })
    expect(calls[0]!.opts.merge("old", "new")).toBe("old\n\nnew")
  })

  it("jobs of two sessions are delivered separately", async () => {
    const b = createReportBatcher({ port })
    b.add(job({ id: "tj_00000001", callerSessionId: "s1" }))
    b.add(job({ id: "tj_00000002", callerSessionId: "s2" }))
    await vi.advanceTimersByTimeAsync(2_100)
    expect(calls.map(c => c.sessionId).sort()).toEqual(["s1", "s2"])
  })

  it("a later batch uses the merge callback to join one still waiting in the queue", async () => {
    const b = createReportBatcher({ port })
    b.add(job({ id: "tj_00000001" }))
    await vi.advanceTimersByTimeAsync(2_100)
    b.add(job({ id: "tj_00000002" }))
    await vi.advanceTimersByTimeAsync(2_100)
    expect(calls).toHaveLength(2)
    const merged = calls[1]!.opts.merge(calls[0]!.text, calls[1]!.text)
    expect(merged).toContain("tj_00000001")
    expect(merged).toContain("tj_00000002")
  })

  it("holds while the session has a pending question and delivers once it is answered", async () => {
    pending.add("s1")
    const b = createReportBatcher({ port })
    b.add(job({ id: "tj_00000001" }))
    await vi.advanceTimersByTimeAsync(2_100)
    b.add(job({ id: "tj_00000002" }))
    await vi.advanceTimersByTimeAsync(10_000)
    expect(calls).toHaveLength(0)
    // Still pending: a resolve event for a new question does not flush.
    for (const l of resolvedListeners) l("s1")
    expect(calls).toHaveLength(0)
    pending.delete("s1")
    for (const l of resolvedListeners) l("s1")
    await vi.advanceTimersByTimeAsync(0)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.text).toContain("tj_00000001")
    expect(calls[0]!.text).toContain("tj_00000002")
  })

  it("reports a delivery failure to onError and drops the batch", async () => {
    const errors: unknown[] = []
    port.deliver = async () => {
      throw new Error("down")
    }
    const b = createReportBatcher({ port, retryMs: 0, onError: (_s, e) => errors.push(e) })
    b.add(job())
    await vi.advanceTimersByTimeAsync(2_100)
    expect(errors).toHaveLength(1)
    expect(b.pending()).toEqual([])
  })

  it("retries a failed delivery once before reporting it, and reports the jobs", async () => {
    const errors: Array<{ err: unknown; ids: string[] }> = []
    let attempts = 0
    port.deliver = async () => {
      attempts++
      if (attempts === 1) throw new Error("context full")
    }
    const b = createReportBatcher({ port, retryMs: 5_000, onError: (_s, err, jobs) => errors.push({ err, ids: jobs.map(j => j.id) }) })
    b.add(job())
    await vi.advanceTimersByTimeAsync(2_100)
    expect(attempts).toBe(1)
    await vi.advanceTimersByTimeAsync(5_100)
    expect(attempts).toBe(2)
    expect(errors).toEqual([])
    // Both attempts fail: onError once, with the job ids.
    port.deliver = async () => {
      throw new Error("down")
    }
    b.add(job())
    await vi.advanceTimersByTimeAsync(2_100 + 5_100)
    expect(errors).toHaveLength(1)
    expect(errors[0]!.ids.length).toBe(1)
  })

  it("drop forgets the reports waiting for a killed session", async () => {
    const b = createReportBatcher({ port })
    b.add(job())
    expect(b.pending()).toEqual(["s1"])
    b.drop("s1")
    expect(b.pending()).toEqual([])
    await vi.advanceTimersByTimeAsync(3_000)
    expect(calls).toHaveLength(0)
  })

  it("a kill during the retry window means no later delivery for that session", async () => {
    let attempts = 0
    port.deliver = async (sessionId, text, opts) => {
      attempts++
      if (attempts === 1) throw new Error("context full")
      calls.push({ sessionId, text, opts })
    }
    const b = createReportBatcher({ port, retryMs: 5_000 })
    b.add(job())
    await vi.advanceTimersByTimeAsync(2_100)
    expect(attempts).toBe(1)
    b.drop("s1")
    await vi.advanceTimersByTimeAsync(20_000)
    expect(attempts).toBe(1)
    expect(calls).toHaveLength(0)
  })

  it("a delivery that fails after its session was dropped is not retried", async () => {
    let fail!: (e: Error) => void
    let attempts = 0
    port.deliver = () => {
      attempts++
      return new Promise<void>((_, rej) => (fail = rej))
    }
    const b = createReportBatcher({ port, retryMs: 5_000 })
    b.add(job())
    await vi.advanceTimersByTimeAsync(2_100)
    b.drop("s1")
    fail(new Error("late"))
    await vi.advanceTimersByTimeAsync(20_000)
    expect(b.pending()).toEqual([])
    expect(attempts).toBe(1)
  })

  it("a question pending at retry time holds the report until it is answered", async () => {
    let attempts = 0
    port.deliver = async (sessionId, text, opts) => {
      attempts++
      if (attempts === 1) throw new Error("context full")
      calls.push({ sessionId, text, opts })
    }
    const b = createReportBatcher({ port, retryMs: 5_000 })
    b.add(job())
    await vi.advanceTimersByTimeAsync(2_100)
    pending.add("s1")
    await vi.advanceTimersByTimeAsync(10_000)
    expect(attempts).toBe(1)
    pending.delete("s1")
    for (const l of resolvedListeners) l("s1")
    await vi.advanceTimersByTimeAsync(0)
    expect(attempts).toBe(2)
    expect(calls).toHaveLength(1)
  })

  it("dropping one session leaves another session's retry alone", async () => {
    const seen: string[] = []
    const failed = new Set<string>()
    port.deliver = async (sessionId, text, opts) => {
      if (!failed.has(sessionId)) {
        failed.add(sessionId)
        throw new Error("context full")
      }
      seen.push(sessionId)
      calls.push({ sessionId, text, opts })
    }
    const b = createReportBatcher({ port, retryMs: 5_000 })
    b.add(job({ id: "tj_00000001", callerSessionId: "s1" }))
    b.add(job({ id: "tj_00000002", callerSessionId: "s2" }))
    await vi.advanceTimersByTimeAsync(2_100)
    b.drop("s1")
    await vi.advanceTimersByTimeAsync(6_000)
    expect(seen).toEqual(["s2"])
  })

  it("keeps the jobs of the first attempt in the retry batch", async () => {
    let attempts = 0
    port.deliver = async (sessionId, text, opts) => {
      attempts++
      if (attempts === 1) throw new Error("x")
      calls.push({ sessionId, text, opts })
    }
    const b = createReportBatcher({ port, retryMs: 5_000 })
    b.add(job({ id: "tj_00000001" }))
    await vi.advanceTimersByTimeAsync(2_100)
    b.add(job({ id: "tj_00000002" }))
    await vi.advanceTimersByTimeAsync(5_100)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.text).toContain("tj_00000001")
    expect(calls[0]!.text).toContain("tj_00000002")
  })

  describe("move (the caller row was superseded)", () => {
    it("re-keys an open window: one delivery, to the successor, with the moved ids", async () => {
      const b = createReportBatcher({ port })
      b.add(job({ id: "tj_00000001", callerSessionId: "s1" }))
      expect(b.move("s1", "s2")).toEqual(["tj_00000001"])
      expect(b.pending()).toEqual(["s2"])
      await vi.advanceTimersByTimeAsync(2_100)
      expect(calls.map(c => c.sessionId)).toEqual(["s2"])
      expect(calls[0]!.opts.coalesceKey).toBe("tool-job:s2")
    })

    it("joins a batch the successor already has, old reports first, one delivery", async () => {
      const b = createReportBatcher({ port })
      b.add(job({ id: "tj_00000002", callerSessionId: "s2" }))
      b.add(job({ id: "tj_00000001", callerSessionId: "s1" }))
      b.move("s1", "s2")
      await vi.advanceTimersByTimeAsync(2_100)
      expect(calls).toHaveLength(1)
      expect(calls[0]!.text.indexOf("tj_00000001")).toBeLessThan(calls[0]!.text.indexOf("tj_00000002"))
    })

    it("a batch held for a question stays held for the successor and flushes when it is answered", async () => {
      pending.add("s1")
      pending.add("s2")
      const b = createReportBatcher({ port })
      b.add(job({ id: "tj_00000001", callerSessionId: "s1" }))
      await vi.advanceTimersByTimeAsync(2_100)
      b.move("s1", "s2")
      await vi.advanceTimersByTimeAsync(10_000)
      expect(calls).toHaveLength(0)
      pending.delete("s2")
      for (const l of resolvedListeners) l("s2")
      await vi.advanceTimersByTimeAsync(0)
      expect(calls.map(c => c.sessionId)).toEqual(["s2"])
    })

    it("a retry batch goes to the successor", async () => {
      let attempts = 0
      port.deliver = async (sessionId, text, opts) => {
        attempts++
        if (attempts === 1) throw new Error("context full")
        calls.push({ sessionId, text, opts })
      }
      const b = createReportBatcher({ port, retryMs: 5_000 })
      b.add(job({ id: "tj_00000001", callerSessionId: "s1" }))
      await vi.advanceTimersByTimeAsync(2_100)
      expect(b.pending()).toEqual(["s1"])
      b.move("s1", "s2")
      await vi.advanceTimersByTimeAsync(2_100)
      expect(calls.map(c => c.sessionId)).toEqual(["s2"])
    })

    it("a delivery in flight that then fails is retried on the successor, and its ids are returned", async () => {
      let fail!: (e: Error) => void
      let attempts = 0
      port.deliver = (sessionId, text, opts) => {
        attempts++
        if (attempts > 1) {
          calls.push({ sessionId, text, opts })
          return Promise.resolve()
        }
        return new Promise<void>((_ok, no) => (fail = no))
      }
      const b = createReportBatcher({ port, retryMs: 1_000 })
      b.add(job({ id: "tj_00000001", callerSessionId: "s1" }))
      await vi.advanceTimersByTimeAsync(2_100)
      expect(b.move("s1", "s2")).toEqual(["tj_00000001"])
      fail(new Error("the old row is retired"))
      await vi.advanceTimersByTimeAsync(1_100)
      expect(calls.map(c => c.sessionId)).toEqual(["s2"])
    })

    // The real order of a restart: the successor is adopted (move), then the old row is killed with a
    // reason that is not kept (`restarted`), which drops the old session's batcher state.
    function flight() {
      const rejects: Array<(e: Error) => void> = []
      let attempts = 0
      port.deliver = (sessionId, text, opts) => {
        attempts++
        if (attempts > 1) {
          calls.push({ sessionId, text, opts })
          return Promise.resolve()
        }
        return new Promise<void>((_ok, no) => rejects.push(no))
      }
      return { reject: (): void => rejects.forEach(r => r(new Error("the old row is retired"))) }
    }

    it("move then drop of the old row (the real restart order): the in-flight report is still retried on the successor", async () => {
      const f = flight()
      const errors: string[] = []
      const b = createReportBatcher({ port, retryMs: 1_000, onError: s => errors.push(s) })
      b.add(job({ id: "tj_00000001", callerSessionId: "s1" }))
      await vi.advanceTimersByTimeAsync(2_100)
      expect(b.move("s1", "s2")).toEqual(["tj_00000001"])
      b.drop("s1")
      f.reject()
      await vi.advanceTimersByTimeAsync(1_100)
      expect(calls.map(c => c.sessionId)).toEqual(["s2"])
      expect(errors).toEqual([])
    })

    it("a kill of the SUCCESSOR while the moved delivery is in flight drops it", async () => {
      const f = flight()
      const b = createReportBatcher({ port, retryMs: 1_000 })
      b.add(job({ id: "tj_00000001", callerSessionId: "s1" }))
      await vi.advanceTimersByTimeAsync(2_100)
      b.move("s1", "s2")
      b.drop("s1")
      b.drop("s2")
      f.reject()
      await vi.advanceTimersByTimeAsync(5_000)
      expect(calls).toEqual([])
      expect(b.pending()).toEqual([])
    })

    it("two moves in a row (s1 to s2 to s3) with the delivery in flight: the retry lands on s3", async () => {
      const f = flight()
      const b = createReportBatcher({ port, retryMs: 1_000 })
      b.add(job({ id: "tj_00000001", callerSessionId: "s1" }))
      await vi.advanceTimersByTimeAsync(2_100)
      expect(b.move("s1", "s2")).toEqual(["tj_00000001"])
      b.drop("s1")
      expect(b.move("s2", "s3")).toEqual(["tj_00000001"])
      b.drop("s2")
      f.reject()
      await vi.advanceTimersByTimeAsync(1_100)
      expect(calls.map(c => c.sessionId)).toEqual(["s3"])
    })

    it("a drop of a row that was not moved still cancels its in-flight delivery (as before)", async () => {
      const f = flight()
      const errors: string[] = []
      const b = createReportBatcher({ port, retryMs: 1_000, onError: s => errors.push(s) })
      b.add(job({ id: "tj_00000001", callerSessionId: "s1" }))
      await vi.advanceTimersByTimeAsync(2_100)
      b.drop("s1")
      f.reject()
      await vi.advanceTimersByTimeAsync(5_000)
      expect(calls).toEqual([])
      expect(errors).toEqual([])
    })

    it("moving a session with nothing waiting is a no-op", () => {
      const b = createReportBatcher({ port })
      expect(b.move("s1", "s2")).toEqual([])
      expect(b.pending()).toEqual([])
    })
  })
})
