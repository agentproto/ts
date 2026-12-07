import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"

// ---------------------------------------------------------------------------
// Same ACP-SDK mocking pattern as client-turn-end-reason.test.ts. These tests
// pin the cancel grace: a prompt the agent never answers after a host cancel is
// ended `cancelled` by the client, which frees the session.
// ---------------------------------------------------------------------------

const mockInitialize = vi.fn()
const mockNewSession = vi.fn()
const mockLoadSession = vi.fn()
const mockSetSessionConfigOption = vi.fn()
const mockPrompt = vi.fn()
const mockCancel = vi.fn()

vi.mock("@agentclientprotocol/sdk", () => ({
  ndJsonStream: () => ({}),
  ClientSideConnection: vi.fn().mockImplementation(() => ({
    initialize: mockInitialize,
    newSession: mockNewSession,
    loadSession: mockLoadSession,
    setSessionConfigOption: mockSetSessionConfigOption,
    prompt: mockPrompt,
    cancel: mockCancel,
    on: vi.fn(),
    off: vi.fn(),
  })),
}))

import { createAcpClient } from "../client/index.js"

function fakeStreams() {
  return { output: new WritableStream(), input: new ReadableStream() }
}

describe("createAcpClient — cancel grace", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    mockInitialize.mockResolvedValue({ agentCapabilities: {} })
    mockNewSession.mockResolvedValue({ sessionId: "sess-grace" })
    mockLoadSession.mockResolvedValue({})
    mockSetSessionConfigOption.mockResolvedValue({})
    mockCancel.mockResolvedValue({})
  })
  afterEach(() => vi.useRealTimers())

  it("ends a cancelled prompt the agent never answers as cancelled and frees the session", async () => {
    let answerFirst!: (v: unknown) => void
    mockPrompt
      .mockReturnValueOnce(new Promise((res) => { answerFirst = res }))
      .mockResolvedValueOnce({ stopReason: "end_turn" })
    const client = await createAcpClient({ ...fakeStreams(), cancelGraceMs: 1000 })
    const session = await client.newSession({ cwd: "/tmp" })
    const first = session.prompt({ messages: [{ type: "text", text: "go" }] })[Symbol.asyncIterator]()
    const next = first.next()
    await session.cancel()
    await vi.advanceTimersByTimeAsync(1000)
    expect(((await next).value as { kind: string; reason?: string })).toMatchObject({ kind: "turn-end", reason: "cancelled" })
    // The session is free again: a new prompt is accepted and runs normally.
    const second = session.prompt({ messages: [{ type: "text", text: "again" }] })[Symbol.asyncIterator]()
    expect(((await second.next()).value as { reason?: string }).reason).toBe("completed")
    // A late answer of the abandoned prompt changes nothing.
    answerFirst({ stopReason: "cancelled" })
    await vi.advanceTimersByTimeAsync(10)
  })

  it("does not fire when the agent answers the cancel in time", async () => {
    let answer!: (v: unknown) => void
    mockPrompt.mockReturnValueOnce(new Promise((res) => { answer = res }))
    const client = await createAcpClient({ ...fakeStreams(), cancelGraceMs: 1000 })
    const session = await client.newSession({ cwd: "/tmp" })
    const it1 = session.prompt({ messages: [{ type: "text", text: "go" }] })[Symbol.asyncIterator]()
    const next = it1.next()
    await session.cancel()
    answer({ stopReason: "cancelled" })
    expect(((await next).value as { reason?: string }).reason).toBe("cancelled")
    await vi.advanceTimersByTimeAsync(5000)
  })

  it("cancelGraceMs: 0 disables it", async () => {
    mockPrompt.mockReturnValueOnce(new Promise(() => {}))
    const client = await createAcpClient({ ...fakeStreams(), cancelGraceMs: 0 })
    const session = await client.newSession({ cwd: "/tmp" })
    const it1 = session.prompt({ messages: [{ type: "text", text: "go" }] })[Symbol.asyncIterator]()
    let settled = false
    void it1.next().then(() => { settled = true })
    await session.cancel()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(settled).toBe(false)
  })
})
