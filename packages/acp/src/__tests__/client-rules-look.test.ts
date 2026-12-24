import { describe, it, expect, vi, beforeEach } from "vitest"

// ---------------------------------------------------------------------------
// Mock the ACP SDK (same pattern as client-on-activity.test.ts) so we can
// drive the `requestPermission` handler directly, as the SDK would when the
// agent raises a `session/request_permission` mid-turn.
// ---------------------------------------------------------------------------

const mockInitialize = vi.fn()
const mockNewSession = vi.fn()
const mockPrompt = vi.fn()
const mockCancel = vi.fn()

interface CapturedHandlers {
  requestPermission: (params: unknown) => Promise<unknown>
  sessionUpdate: (params: unknown) => Promise<void>
}
let capturedHandlersFactory: (() => CapturedHandlers) | undefined

vi.mock("@agentclientprotocol/sdk/unstable", async () =>
  (await import("./fixtures/mock-sdk.js")).mockAcpSdk({
    rpc: () => ({
      initialize: mockInitialize,
      newSession: mockNewSession,
      loadSession: vi.fn().mockResolvedValue({}),
      setSessionConfigOption: vi.fn().mockResolvedValue({}),
      prompt: mockPrompt,
      cancel: mockCancel,
    }),
    onConnect: handlers => {
      capturedHandlersFactory = handlers
    },
  }),
)

import { createAcpClient } from "../client/index.js"
import type { StreamEvent } from "../types.js"

function fakeStreams() {
  return { output: new WritableStream(), input: new ReadableStream() }
}

const PERM_PARAMS = {
  sessionId: "sess-hold",
  toolCall: { toolCallId: "tc-1", title: "Write" },
  options: [
    { optionId: "a", name: "Allow once", kind: "allow_once" },
    { optionId: "r", name: "Reject", kind: "reject_once" },
  ],
}

describe("createAcpClient — hold by rules (rulesLook)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    capturedHandlersFactory = undefined
    mockInitialize.mockResolvedValue({ agentCapabilities: {} })
    mockNewSession.mockResolvedValue({ sessionId: "sess-hold" })
    mockPrompt.mockReturnValue(new Promise(() => {}))
    mockCancel.mockResolvedValue({})
  })

  it("a request no rule speaks about gets the answer of the handler, with no agent-prompt", async () => {
    const answer = { outcome: { outcome: "selected", optionId: "a" } }
    const requestPermission = vi.fn().mockResolvedValue(answer)
    const look = vi.fn().mockResolvedValue(false)
    const client = await createAcpClient({ ...fakeStreams(), rulesLook: look, handlers: { requestPermission } as never })
    await client.newSession({ cwd: "/tmp" })
    expect(await capturedHandlersFactory!().requestPermission(PERM_PARAMS)).toEqual(answer)
    expect(look).toHaveBeenCalledWith(PERM_PARAMS)
    expect(requestPermission).toHaveBeenCalledTimes(1)
  })

  it("a request a rule speaks about is held, as with permissionHold", async () => {
    const requestPermission = vi.fn()
    const client = await createAcpClient({ ...fakeStreams(), rulesLook: async () => true, handlers: { requestPermission } as never })
    const session = await client.newSession({ cwd: "/tmp" })
    const iter = session.prompt({ messages: [{ type: "text", text: "go" }] })[Symbol.asyncIterator]()
    let resolved: unknown
    const rpc = capturedHandlersFactory!().requestPermission(PERM_PARAMS).then(r => { resolved = r })
    const { value } = await iter.next()
    const evt = value as Extract<StreamEvent, { kind: "agent-prompt" }>
    expect(evt.kind).toBe("agent-prompt")
    expect(evt.toolCallId).toMatch(/^perm_/)
    await Promise.resolve()
    expect(resolved).toBeUndefined()
    expect(requestPermission).not.toHaveBeenCalled()
    expect(client.respondPermission(evt.toolCallId, { optionId: "a" })).toBe(true)
    await rpc
    expect(resolved).toMatchObject({ outcome: { outcome: "selected", optionId: "a" } })
  })

  it("a look that fails holds the request: an error never approves", async () => {
    const requestPermission = vi.fn()
    const client = await createAcpClient({ ...fakeStreams(), rulesLook: async () => { throw new Error("rules unreadable") }, handlers: { requestPermission } as never })
    const session = await client.newSession({ cwd: "/tmp" })
    const iter = session.prompt({ messages: [{ type: "text", text: "go" }] })[Symbol.asyncIterator]()
    void capturedHandlersFactory!().requestPermission(PERM_PARAMS)
    const { value } = await iter.next()
    expect((value as { kind: string }).kind).toBe("agent-prompt")
    expect(requestPermission).not.toHaveBeenCalled()
  })

  it("does not advertise or hold elicitations: only permissionHold does", async () => {
    const createElicitation = vi.fn().mockResolvedValue({ action: "accept" })
    const client = await createAcpClient({ ...fakeStreams(), rulesLook: async () => true, handlers: { createElicitation } as never })
    await client.newSession({ cwd: "/tmp" })
    const init = mockInitialize.mock.calls[0]![0] as { clientCapabilities?: { elicitation?: unknown } }
    expect(init.clientCapabilities?.elicitation).toBeUndefined()
  })
})

describe("createAcpClient — release under permissionHold (permissionRelease)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    capturedHandlersFactory = undefined
    mockInitialize.mockResolvedValue({ agentCapabilities: {} })
    mockNewSession.mockResolvedValue({ sessionId: "sess-hold" })
    mockPrompt.mockReturnValue(new Promise(() => {}))
    mockCancel.mockResolvedValue({})
  })

  it("a request the release look frees goes to the handler once, with no agent-prompt", async () => {
    const answer = { outcome: { outcome: "selected", optionId: "a" } }
    const requestPermission = vi.fn().mockResolvedValue(answer)
    const release = vi.fn().mockResolvedValue(true)
    const client = await createAcpClient({ ...fakeStreams(), permissionHold: true, permissionRelease: release, handlers: { requestPermission } as never })
    const session = await client.newSession({ cwd: "/tmp" })
    // An open prompt stream: an agent-prompt event, if one were emitted, would be the next thing it yields.
    const iter = session.prompt({ messages: [{ type: "text", text: "go" }] })[Symbol.asyncIterator]()
    const next = iter.next()
    expect(await capturedHandlersFactory!().requestPermission(PERM_PARAMS)).toEqual(answer)
    expect(release).toHaveBeenCalledWith(PERM_PARAMS)
    expect(requestPermission).toHaveBeenCalledTimes(1)
    expect(await Promise.race([next, new Promise<string>(r => setTimeout(() => r("no event"), 50))])).toBe("no event")
  })

  it.each([
    ["says false", async () => false],
    ["throws", async () => { throw new Error("report unreadable") }],
  ])("a release look that %s leaves the request held", async (_label, release) => {
    const requestPermission = vi.fn()
    const client = await createAcpClient({ ...fakeStreams(), permissionHold: true, permissionRelease: release, handlers: { requestPermission } as never })
    const session = await client.newSession({ cwd: "/tmp" })
    const iter = session.prompt({ messages: [{ type: "text", text: "go" }] })[Symbol.asyncIterator]()
    void capturedHandlersFactory!().requestPermission(PERM_PARAMS)
    const { value } = await iter.next()
    expect((value as { kind: string }).kind).toBe("agent-prompt")
    expect(requestPermission).not.toHaveBeenCalled()
  })

  it("without permissionHold the release look is never consulted", async () => {
    const release = vi.fn().mockResolvedValue(true)
    const requestPermission = vi.fn().mockResolvedValue({ outcome: { outcome: "cancelled" } })
    const client = await createAcpClient({ ...fakeStreams(), permissionRelease: release, handlers: { requestPermission } as never })
    await client.newSession({ cwd: "/tmp" })
    await capturedHandlersFactory!().requestPermission(PERM_PARAMS)
    expect(release).not.toHaveBeenCalled()
  })
})
