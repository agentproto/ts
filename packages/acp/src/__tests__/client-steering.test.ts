import { describe, it, expect } from "vitest"
import { AgentSideConnection, ndJsonStream } from "@agentclientprotocol/sdk"

import { ACP_STEER_METHOD, createAcpClient, isSteeringAdvertised } from "../client/index.js"
import type { StreamEvent } from "../types.js"

// ---------------------------------------------------------------------------
// A real (in-process) ACP agent over the real SDK wire, standing in for
// claude-agent-acp's steering extension: it advertises (or not)
// `InitializeResponse._meta.steering.supported`, holds a prompt open until
// released, and answers `_session/steering` with a scripted outcome.
// ---------------------------------------------------------------------------

const SESSION_ID = "sess-steer"

interface FakeAgent {
  steerCalls: Array<{ method: string; params: Record<string, unknown> }>
  /** Every `session/prompt` content array the agent received, in order. */
  promptCalls: unknown[]
  /** What the next `_session/steering` resolves to (or a throw). */
  nextOutcome: string | Error
  /** When set, the NEXT `session/prompt` throws this instead of running. */
  failPrompt?: Error
  releasePrompt(): void
}

function startFakeAgent(opts: { advertise: boolean }) {
  const toAgent = new TransformStream<Uint8Array, Uint8Array>()
  const toClient = new TransformStream<Uint8Array, Uint8Array>()
  const releases: Array<() => void> = []
  const agent: FakeAgent = {
    steerCalls: [],
    promptCalls: [],
    nextOutcome: "injected",
    releasePrompt: () => {
      for (const release of releases.splice(0)) release()
    },
  }
  const conn = new AgentSideConnection(
    () => ({
      async initialize() {
        return {
          protocolVersion: 1,
          agentCapabilities: {},
          ...(opts.advertise ? { _meta: { steering: { supported: true }, other: 1 } } : {}),
        } as never
      },
      async newSession() {
        return { sessionId: SESSION_ID }
      },
      async authenticate() {
        return {}
      },
      async prompt(params: { prompt?: unknown }) {
        agent.promptCalls.push(params.prompt)
        if (agent.failPrompt) {
          const err = agent.failPrompt
          agent.failPrompt = undefined
          throw err
        }
        await new Promise<void>(resolve => {
          releases.push(resolve)
        })
        return { stopReason: "end_turn" }
      },
      async cancel() {},
      async extMethod(method: string, params: Record<string, unknown>) {
        agent.steerCalls.push({ method, params })
        if (agent.nextOutcome instanceof Error) throw agent.nextOutcome
        return { outcome: agent.nextOutcome }
      },
    }),
    ndJsonStream(toClient.writable, toAgent.readable),
  )
  void conn
  return { agent, clientStreams: { output: toAgent.writable, input: toClient.readable } }
}

async function drain(iter: AsyncIterable<StreamEvent>): Promise<void> {
  for await (const _ of iter) void _
}

const tick = () => new Promise(resolve => setTimeout(resolve, 20))

describe("createAcpClient — steering", () => {
  it("keeps the top-level initialize _meta and reads steering.supported from it", async () => {
    const { clientStreams } = startFakeAgent({ advertise: true })
    const client = await createAcpClient(clientStreams)
    expect(client.initMeta).toEqual({ steering: { supported: true }, other: 1 })
    expect(client.steeringSupported).toBe(true)
    const session = await client.newSession({ cwd: "/tmp" })
    expect(session.steeringSupported).toBe(true)
  })

  it("steer() during OUR prompt injects via _session/steering with idleBehavior:promptRequired", async () => {
    const { agent, clientStreams } = startFakeAgent({ advertise: true })
    const client = await createAcpClient(clientStreams)
    const session = await client.newSession({ cwd: "/tmp" })
    const turn = drain(session.prompt({ messages: [{ type: "text", text: "work" }] }))
    await tick()
    expect(await session.steer("a child reported: done")).toBe("steered")
    expect(agent.steerCalls).toEqual([
      {
        method: ACP_STEER_METHOD,
        params: {
          sessionId: SESSION_ID,
          prompt: [{ type: "text", text: "a child reported: done" }],
          _meta: { steering: { idleBehavior: "promptRequired" } },
        },
      },
    ])
    // Block arrays are forwarded verbatim.
    await session.steer([{ type: "text", text: "x" }, { type: "text", text: "y" }])
    expect(agent.steerCalls[1]!.params.prompt).toEqual([
      { type: "text", text: "x" },
      { type: "text", text: "y" },
    ])
    agent.releasePrompt()
    await turn
  })

  it("maps the agent's promptRequired outcome, and never hits the wire with no host turn in flight", async () => {
    const { agent, clientStreams } = startFakeAgent({ advertise: true })
    const client = await createAcpClient(clientStreams)
    const session = await client.newSession({ cwd: "/tmp" })
    // Idle (no prompt() of ours in flight): refused locally.
    expect(await session.steer("hi")).toBe("promptRequired")
    expect(agent.steerCalls).toEqual([])
    // In flight but the agent says its turn already settled (race).
    const turn = drain(session.prompt({ messages: [{ type: "text", text: "work" }] }))
    await tick()
    agent.nextOutcome = "promptRequired"
    expect(await session.steer("hi")).toBe("promptRequired")
    agent.releasePrompt()
    await turn
  })

  it("unsupported: not advertised ⇒ nothing sent; a rejection or unknown outcome ⇒ unsupported", async () => {
    const off = startFakeAgent({ advertise: false })
    const c1 = await createAcpClient(off.clientStreams)
    expect(c1.steeringSupported).toBe(false)
    expect(c1.initMeta).toBeUndefined()
    const s1 = await c1.newSession({ cwd: "/tmp" })
    const t1 = drain(s1.prompt({ messages: [{ type: "text", text: "w" }] }))
    await tick()
    expect(await s1.steer("hi")).toBe("unsupported")
    expect(off.agent.steerCalls).toEqual([])
    off.agent.releasePrompt()
    await t1

    const on = startFakeAgent({ advertise: true })
    const c2 = await createAcpClient(on.clientStreams)
    const s2 = await c2.newSession({ cwd: "/tmp" })
    const t2 = drain(s2.prompt({ messages: [{ type: "text", text: "w" }] }))
    await tick()
    on.agent.nextOutcome = new Error("boom")
    expect(await s2.steer("hi")).toBe("unsupported")
    on.agent.nextOutcome = "somethingNew"
    expect(await s2.steer("hi")).toBe("unsupported")
    // A wrapper that ignored the opt-in and started a turn DID deliver it.
    on.agent.nextOutcome = "startedNewTurn"
    expect(await s2.steer("hi")).toBe("steered")
    on.agent.releasePrompt()
    await t2
  })
})

describe("createAcpClient — concurrent-prompt steering", () => {
  // Some ACP servers (opencode) do not implement the `_session/steering`
  // extension but DO fold a user message that arrives mid-turn into the
  // running loop at its next step. For those the adapter opts in to
  // `concurrentPromptSteering`, which makes a second `session/prompt` the
  // steer vehicle instead of `_session/steering`.
  it("sends a second session/prompt (not _session/steering) and reports steered", async () => {
    const { agent, clientStreams } = startFakeAgent({ advertise: false })
    const client = await createAcpClient({ ...clientStreams, concurrentPromptSteering: true })
    // Effective capability: the runtime gates steering on this flag, so an
    // opted-in concurrent-prompt harness must report true even though it
    // never advertised the extension.
    expect(client.steeringSupported).toBe(true)
    const session = await client.newSession({ cwd: "/tmp" })
    expect(session.steeringSupported).toBe(true)
    const turn = drain(session.prompt({ messages: [{ type: "text", text: "long task" }] }))
    await tick()
    expect(await session.steer("stop doing X, do Y")).toBe("steered")
    // The concurrent prompt travels over the wire asynchronously.
    await tick()
    // The steering extension was never used...
    expect(agent.steerCalls).toEqual([])
    // ...and the correction went out as a plain, concurrent prompt.
    expect(agent.promptCalls).toEqual([
      [{ type: "text", text: "long task" }],
      [{ type: "text", text: "stop doing X, do Y" }],
    ])
    agent.releasePrompt()
    await turn
  })

  it("prefers the _session/steering extension when both paths are available", async () => {
    const { agent, clientStreams } = startFakeAgent({ advertise: true })
    const client = await createAcpClient({ ...clientStreams, concurrentPromptSteering: true })
    const session = await client.newSession({ cwd: "/tmp" })
    const turn = drain(session.prompt({ messages: [{ type: "text", text: "w" }] }))
    await tick()
    expect(await session.steer("hi")).toBe("steered")
    expect(agent.steerCalls).toHaveLength(1)
    await tick()
    // Only the original prompt: the extension was used, not a second prompt.
    expect(agent.promptCalls).toHaveLength(1)
    agent.releasePrompt()
    await turn
  })

  it("returns unsupported when the concurrent prompt is rejected within the ack window", async () => {
    const { agent, clientStreams } = startFakeAgent({ advertise: false })
    const client = await createAcpClient({ ...clientStreams, concurrentPromptSteering: true })
    const session = await client.newSession({ cwd: "/tmp" })
    const turn = drain(session.prompt({ messages: [{ type: "text", text: "long task" }] }))
    await tick()
    agent.failPrompt = new Error("cannot accept a concurrent prompt")
    // The fast rejection is surfaced as unsupported so the caller can queue it.
    expect(await session.steer("correction")).toBe("unsupported")
    expect(agent.promptCalls).toHaveLength(2)
    agent.releasePrompt()
    await turn
  })

  it("refuses locally (promptRequired) when no host turn is in flight", async () => {
    const { agent, clientStreams } = startFakeAgent({ advertise: false })
    const client = await createAcpClient({ ...clientStreams, concurrentPromptSteering: true })
    const session = await client.newSession({ cwd: "/tmp" })
    expect(await session.steer("hi")).toBe("promptRequired")
    expect(agent.promptCalls).toEqual([])
  })

  it("without the opt-in, a non-advertising agent still reports steering unsupported", async () => {
    const { clientStreams } = startFakeAgent({ advertise: false })
    const client = await createAcpClient(clientStreams)
    expect(client.steeringSupported).toBe(false)
    const session = await client.newSession({ cwd: "/tmp" })
    expect(session.steeringSupported).toBe(false)
  })
})

describe("isSteeringAdvertised", () => {
  it("requires steering.supported === true", () => {
    expect(isSteeringAdvertised({ steering: { supported: true } })).toBe(true)
    expect(isSteeringAdvertised({ steering: { supported: "yes" } })).toBe(false)
    expect(isSteeringAdvertised({ steering: true })).toBe(false)
    expect(isSteeringAdvertised(undefined)).toBe(false)
  })
})
