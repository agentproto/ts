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
  ClientSideConnection: vi.fn().mockImplementation((handlersFactory: typeof capturedHandlersFactory) => {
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

  it("accumulates per-turn prompt usage across multiple turns (not last-turn-only)", async () => {
    mockPrompt
      .mockResolvedValueOnce({ stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 10 } })
      .mockResolvedValueOnce({ stopReason: "end_turn", usage: { inputTokens: 250, outputTokens: 20 } })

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
    expect(first).toMatchObject({ tokensIn: 100, tokensOut: 10 })
    const second = turns[1]!.find(e => e.kind === "usage_update")
    expect(second).toMatchObject({ tokensIn: 350, tokensOut: 30 })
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
        tokensIn: 10,
        tokensOut: 2,
        cachedReadTokens: 40,
        cachedWriteTokens: 5,
        thoughtTokens: 7,
      },
    })

    const { value } = await iter.next()
    expect(value).toMatchObject({
      kind: "usage_update",
      tokensIn: 10,
      tokensOut: 2,
      cacheReadTokens: 40,
      cacheWriteTokens: 5,
      reasoningTokens: 7,
    })
  })
})
