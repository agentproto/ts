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
  sessionId: "sess-name",
  toolCall: { toolCallId: "tc-1", title: "Write new.txt" },
  options: [
    { optionId: "a", name: "Allow once", kind: "allow_once" },
    { optionId: "r", name: "Reject", kind: "reject_once" },
  ],
}

async function firstPrompt(opts: Record<string, unknown>) {
  const client = await createAcpClient({ ...fakeStreams(), permissionHold: true, ...opts })
  const session = await client.newSession({ cwd: "/tmp" })
  const iter = session.prompt({ messages: [{ type: "text", text: "go" }] })[Symbol.asyncIterator]()
  const handlers = capturedHandlersFactory!()
  void handlers.requestPermission(PERM_PARAMS)
  const { value } = await iter.next()
  return value as Extract<StreamEvent, { kind: "agent-prompt" }>
}

describe("a held permission request carries the tool's own name next to its title", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    capturedHandlersFactory = undefined
    mockInitialize.mockResolvedValue({ agentCapabilities: {} })
    mockNewSession.mockResolvedValue({ sessionId: "sess-name" })
    mockPrompt.mockReturnValue(new Promise(() => {}))
    mockCancel.mockResolvedValue({})
  })

  it("the host's resolver gives the name: it rides as resolvedToolName and toolName stays the title", async () => {
    const seen: unknown[] = []
    const evt = await firstPrompt({ permissionToolName: (p: unknown) => { seen.push(p); return "Write" } })
    expect(evt.toolName).toBe("Write new.txt")
    expect(evt.resolvedToolName).toBe("Write")
    expect(seen).toHaveLength(1)
    expect((seen[0] as { toolCall: { toolCallId: string } }).toolCall.toolCallId).toBe("tc-1")
  })

  it("the resolver finds no name: the event carries the title alone, no resolvedToolName key", async () => {
    const evt = await firstPrompt({ permissionToolName: () => undefined })
    expect(evt.toolName).toBe("Write new.txt")
    expect("resolvedToolName" in evt).toBe(false)
  })

  it("a resolver that throws gives no name: the request is still held, with its title alone", async () => {
    const evt = await firstPrompt({ permissionToolName: () => { throw new Error("boom") } })
    expect(evt.toolName).toBe("Write new.txt")
    expect("resolvedToolName" in evt).toBe(false)
  })

  it("no resolver (every other host): the event is what it was", async () => {
    const evt = await firstPrompt({})
    expect(evt.toolName).toBe("Write new.txt")
    expect("resolvedToolName" in evt).toBe(false)
  })

  it("a name the request itself declares rides apart as declaredToolName, never as resolvedToolName", async () => {
    const evt = await firstPrompt({ permissionDeclaredName: () => "shell" })
    expect(evt.toolName).toBe("Write new.txt")
    expect(evt.declaredToolName).toBe("shell")
    expect("resolvedToolName" in evt).toBe(false)
  })

  it("no declared name, or a resolver that throws: no declaredToolName key, and the request is still held", async () => {
    for (const permissionDeclaredName of [undefined, () => undefined, () => { throw new Error("boom") }]) {
      const evt = await firstPrompt(permissionDeclaredName ? { permissionDeclaredName } : {})
      expect("declaredToolName" in evt).toBe(false)
      expect(evt.toolName).toBe("Write new.txt")
    }
  })
})
