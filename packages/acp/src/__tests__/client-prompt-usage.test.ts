import { describe, it, expect, vi, beforeEach } from "vitest"

// Same ACP-SDK mocking pattern as client-plan-usage-events.test.ts. Captures
// the handlers factory so notification-driven tests can drive sessionUpdate,
// and mocks `prompt()` so the response's non-standard `usage` can be inspected.
const mockInitialize = vi.fn()
const mockNewSession = vi.fn()
const mockLoadSession = vi.fn()
const mockSetSessionConfigOption = vi.fn()
const mockPrompt = vi.fn()
const mockCancel = vi.fn()

let capturedHandlersFactory: (() => { sessionUpdate: (params: unknown) => Promise<void> }) | undefined

vi.mock("@agentclientprotocol/sdk", () => ({
  ndJsonStream: () => ({}),
  ClientSideConnection: vi.fn().mockImplementation(function (this: unknown, handlersFactory: typeof capturedHandlersFactory) {
    capturedHandlersFactory = handlersFactory
    return {
      initialize: mockInitialize,
      newSession: mockNewSession,
      loadSession: mockLoadSession,
      setSessionConfigOption: mockSetSessionConfigOption,
      prompt: mockPrompt,
      cancel: mockCancel,
      on: vi.fn(),
      off: vi.fn(),
    }
  }),
}))

import { createAcpClient } from "../client/index.js"

function fakeStreams() {
  return { output: new WritableStream(), input: new ReadableStream() }
}

async function collectTurn(usage?: Record<string, unknown>) {
  mockPrompt.mockResolvedValueOnce({ stopReason: "end_turn", ...(usage ? { usage } : {}) })
  const client = await createAcpClient({ ...fakeStreams() })
  const session = await client.newSession({ cwd: "/tmp" })
  const events: Array<Record<string, unknown>> = []
  for await (const evt of session.prompt({ messages: [{ type: "text", text: "go" }] })) {
    events.push(evt as Record<string, unknown>)
  }
  return events
}

describe("createAcpClient — prompt-response token usage", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    capturedHandlersFactory = undefined
    mockInitialize.mockResolvedValue({ agentCapabilities: {} })
    mockNewSession.mockResolvedValue({ sessionId: "sess-usage" })
    mockLoadSession.mockResolvedValue({})
    mockSetSessionConfigOption.mockResolvedValue({})
    mockCancel.mockResolvedValue({})
  })

  it("publishes the prompt response's camelCase usage as a usage_update before turn-end", async () => {
    const events = await collectTurn({
      inputTokens: 9349,
      outputTokens: 30,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
      thoughtTokens: 28,
      totalTokens: 9379,
    })

    const usage = events.find(e => e.kind === "usage_update")
    expect(usage).toEqual({
      kind: "usage_update",
      sessionId: "sess-usage",
      size: 0,
      used: 0,
      tokensIn: 9349,
      tokensOut: 30,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 28,
    })
    // The usage frame precedes the terminal turn-end.
    expect(events[events.length - 1]).toMatchObject({ kind: "turn-end", reason: "completed" })
    expect(events.indexOf(usage as never)).toBeLessThan(events.length - 1)
  })

  it("treats prompt-response inputTokens as total prompt tokens and subtracts cached reads", async () => {
    const events = await collectTurn({
      inputTokens: 1000,
      outputTokens: 30,
      cachedReadTokens: 400,
      cachedWriteTokens: 0,
    })

    expect(events.find(e => e.kind === "usage_update")).toMatchObject({
      kind: "usage_update",
      tokensIn: 600,
      tokensOut: 30,
      cacheReadTokens: 400,
      cacheWriteTokens: 0,
    })
  })

  it("accumulates per-turn prompt usage across multiple turns (not last-turn-only)", async () => {
    mockPrompt
      .mockResolvedValueOnce({ stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 100, cachedReadTokens: 20 } })
      .mockResolvedValueOnce({ stopReason: "end_turn", usage: { inputTokens: 50, outputTokens: 20, cachedReadTokens: 10 } })

    const client = await createAcpClient({ ...fakeStreams() })
    const session = await client.newSession({ cwd: "/tmp" })

    const turns: Array<Array<Record<string, unknown>>> = []
    for (let i = 0; i < 2; i++) {
      const events: Array<Record<string, unknown>> = []
      for await (const evt of session.prompt({ messages: [{ type: "text", text: "go" }] })) {
        events.push(evt as Record<string, unknown>)
      }
      turns.push(events)
    }

    const first = turns[0]!.find(e => e.kind === "usage_update")
    expect(first).toMatchObject({ tokensIn: 80, tokensOut: 100, cacheReadTokens: 20 })
    // Second turn reports per-turn deltas smaller than the running total, so
    // they are added (not treated as a cumulative snapshot).
    const second = turns[1]!.find(e => e.kind === "usage_update")
    expect(second).toMatchObject({ tokensIn: 120, tokensOut: 120, cacheReadTokens: 30 })
  })

  it("keeps cumulative prompt-response totals when an agent reports session totals per turn", async () => {
    mockPrompt
      .mockResolvedValueOnce({ stopReason: "end_turn", usage: { inputTokens: 1000, outputTokens: 100, cachedReadTokens: 200 } })
      .mockResolvedValueOnce({ stopReason: "end_turn", usage: { inputTokens: 2500, outputTokens: 300, cachedReadTokens: 400 } })

    const client = await createAcpClient({ ...fakeStreams() })
    const session = await client.newSession({ cwd: "/tmp" })

    const turns: Array<Array<Record<string, unknown>>> = []
    for (let i = 0; i < 2; i++) {
      const events: Array<Record<string, unknown>> = []
      for await (const evt of session.prompt({ messages: [{ type: "text", text: "go" }] })) {
        events.push(evt as Record<string, unknown>)
      }
      turns.push(events)
    }

    const first = turns[0]!.find(e => e.kind === "usage_update")
    expect(first).toMatchObject({ tokensIn: 800, tokensOut: 100, cacheReadTokens: 200 })
    // Second response is a cumulative session total (>= previous total), so the
    // running total must stay at that cumulative value, not 800+2100.
    const second = turns[1]!.find(e => e.kind === "usage_update")
    expect(second).toMatchObject({ tokensIn: 2100, tokensOut: 300, cacheReadTokens: 400 })
  })

  it("keeps cumulative totals when normalized input decreases because cache hits grew", async () => {
    mockPrompt
      .mockResolvedValueOnce({ stopReason: "end_turn", usage: { inputTokens: 1000, outputTokens: 100, cachedReadTokens: 200 } })
      .mockResolvedValueOnce({ stopReason: "end_turn", usage: { inputTokens: 1200, outputTokens: 150, cachedReadTokens: 600 } })

    const client = await createAcpClient({ ...fakeStreams() })
    const session = await client.newSession({ cwd: "/tmp" })

    const turns: Array<Array<Record<string, unknown>>> = []
    for (let i = 0; i < 2; i++) {
      const events: Array<Record<string, unknown>> = []
      for await (const evt of session.prompt({ messages: [{ type: "text", text: "go" }] })) {
        events.push(evt as Record<string, unknown>)
      }
      turns.push(events)
    }

    const first = turns[0]!.find(e => e.kind === "usage_update")
    expect(first).toMatchObject({ tokensIn: 800, tokensOut: 100, cacheReadTokens: 200 })
    // Raw values are monotonic (cumulative), even though normalized tokensIn
    // drops (800 -> 600) because cache reads grew. Must not be treated as delta.
    const second = turns[1]!.find(e => e.kind === "usage_update")
    expect(second).toMatchObject({ tokensIn: 600, tokensOut: 150, cacheReadTokens: 600 })
  })

  it("treats a delta turn larger than the running total as delta (not cumulative)", async () => {
    mockPrompt
      .mockResolvedValueOnce({ stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 100 } })
      .mockResolvedValueOnce({ stopReason: "end_turn", usage: { inputTokens: 150, outputTokens: 20 } })

    const client = await createAcpClient({ ...fakeStreams() })
    const session = await client.newSession({ cwd: "/tmp" })

    const turns: Array<Array<Record<string, unknown>>> = []
    for (let i = 0; i < 2; i++) {
      const events: Array<Record<string, unknown>> = []
      for await (const evt of session.prompt({ messages: [{ type: "text", text: "go" }] })) {
        events.push(evt as Record<string, unknown>)
      }
      turns.push(events)
    }

    const first = turns[0]!.find(e => e.kind === "usage_update")
    expect(first).toMatchObject({ tokensIn: 100, tokensOut: 100 })
    // outputTokens decreased (20 < 100) so this is a delta, even though
    // inputTokens (150) is larger than the running total.
    const second = turns[1]!.find(e => e.kind === "usage_update")
    expect(second).toMatchObject({ tokensIn: 250, tokensOut: 120 })
  })

  it("sums a delta agent that grows on all fields across >=3 turns (no false cumulative latch)", async () => {
    mockPrompt
      .mockResolvedValueOnce({ stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 100 } })
      .mockResolvedValueOnce({ stopReason: "end_turn", usage: { inputTokens: 50, outputTokens: 50 } })
      .mockResolvedValueOnce({ stopReason: "end_turn", usage: { inputTokens: 150, outputTokens: 150 } })
      .mockResolvedValueOnce({ stopReason: "end_turn", usage: { inputTokens: 200, outputTokens: 200 } })

    const client = await createAcpClient({ ...fakeStreams() })
    const session = await client.newSession({ cwd: "/tmp" })

    const turns: Array<Array<Record<string, unknown>>> = []
    for (let i = 0; i < 4; i++) {
      const events: Array<Record<string, unknown>> = []
      for await (const evt of session.prompt({ messages: [{ type: "text", text: "go" }] })) {
        events.push(evt as Record<string, unknown>)
      }
      turns.push(events)
    }

    expect(turns[0]!.find(e => e.kind === "usage_update")).toMatchObject({ tokensIn: 100, tokensOut: 100 })
    // Turn 2 decreases => establishes delta mode (and sums).
    expect(turns[1]!.find(e => e.kind === "usage_update")).toMatchObject({ tokensIn: 150, tokensOut: 150 })
    // Turns 3-4 grow on all fields but must keep summing (delta), not latch to cumulative.
    expect(turns[2]!.find(e => e.kind === "usage_update")).toMatchObject({ tokensIn: 300, tokensOut: 300 })
    expect(turns[3]!.find(e => e.kind === "usage_update")).toMatchObject({ tokensIn: 500, tokensOut: 500 })
  })

  it("keeps cumulative totals when a cumulative agent resets/decreases counters", async () => {
    mockPrompt
      .mockResolvedValueOnce({ stopReason: "end_turn", usage: { inputTokens: 1000, outputTokens: 100 } })
      .mockResolvedValueOnce({ stopReason: "end_turn", usage: { inputTokens: 2500, outputTokens: 300 } })
      .mockResolvedValueOnce({ stopReason: "end_turn", usage: { inputTokens: 500, outputTokens: 50 } })

    const client = await createAcpClient({ ...fakeStreams() })
    const session = await client.newSession({ cwd: "/tmp" })

    const turns: Array<Array<Record<string, unknown>>> = []
    for (let i = 0; i < 3; i++) {
      const events: Array<Record<string, unknown>> = []
      for await (const evt of session.prompt({ messages: [{ type: "text", text: "go" }] })) {
        events.push(evt as Record<string, unknown>)
      }
      turns.push(events)
    }

    expect(turns[0]!.find(e => e.kind === "usage_update")).toMatchObject({ tokensIn: 1000, tokensOut: 100 })
    expect(turns[1]!.find(e => e.kind === "usage_update")).toMatchObject({ tokensIn: 2500, tokensOut: 300 })
    // A reset/decrease in cumulative mode is a fresh cumulative baseline, not a delta.
    expect(turns[2]!.find(e => e.kind === "usage_update")).toMatchObject({ tokensIn: 500, tokensOut: 50 })
  })

  it("emits no usage_update when the prompt response carries no usage", async () => {
    const events = await collectTurn()
    expect(events.some(e => e.kind === "usage_update")).toBe(false)
  })

  it("maps cache/thinking tokens from an in-band usage_update notification", async () => {
    mockPrompt.mockReturnValue(new Promise(() => {}))
    const client = await createAcpClient({ ...fakeStreams() })
    const session = await client.newSession({ cwd: "/tmp" })
    const iter = session.prompt({ messages: [{ type: "text", text: "go" }] })[Symbol.asyncIterator]()

    await capturedHandlersFactory!().sessionUpdate({
      sessionId: "sess-usage",
      update: {
        sessionUpdate: "usage_update",
        size: 200_000,
        used: 1_500,
        tokensIn: 50,
        tokensOut: 2,
        cachedReadTokens: 40,
        cachedWriteTokens: 5,
        thoughtTokens: 7,
      },
    })

    const { value } = await iter.next()
    expect(value).toMatchObject({
      kind: "usage_update",
      tokensIn: 5,
      tokensOut: 2,
      cacheReadTokens: 40,
      cacheWriteTokens: 5,
      reasoningTokens: 7,
    })
  })

  it("normalizes ACP-wire usage_update names where input_tokens includes cached reads and writes", async () => {
    mockPrompt.mockReturnValue(new Promise(() => {}))
    const client = await createAcpClient({ ...fakeStreams() })
    const session = await client.newSession({ cwd: "/tmp" })
    const iter = session.prompt({ messages: [{ type: "text", text: "go" }] })[Symbol.asyncIterator]()

    await capturedHandlersFactory!().sessionUpdate({
      sessionId: "sess-usage",
      update: {
        sessionUpdate: "usage_update",
        size: 200_000,
        used: 1_500,
        input_tokens: 1000,
        output_tokens: 30,
        cached_read_input_tokens: 400,
        cache_creation_input_tokens: 50,
      },
    })

    const { value } = await iter.next()
    expect(value).toMatchObject({
      kind: "usage_update",
      tokensIn: 550,
      tokensOut: 30,
      cacheReadTokens: 400,
      cacheWriteTokens: 50,
    })
  })
})
