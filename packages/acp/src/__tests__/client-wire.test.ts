import { afterEach, describe, it, expect, vi } from "vitest"

import { ACP_STEER_METHOD, createAcpClient, type AcpClientOptions } from "../client/index.js"
import type { StreamEvent } from "../types.js"

// ---------------------------------------------------------------------------
// The agent side here is hand-written newline-delimited JSON-RPC, no SDK: it
// pins the ACP v1 bytes `createAcpClient` puts on the wire and how it reacts
// to raw frames, whatever SDK version sits underneath.
// ---------------------------------------------------------------------------

type Frame = Record<string, unknown> & { method?: string; id?: unknown; params?: unknown }

const SESSION_ID = "sess-wire"

function startRawAgent() {
  const toAgent = new TransformStream<Uint8Array, Uint8Array>()
  const toClient = new TransformStream<Uint8Array, Uint8Array>()
  const writer = toClient.writable.getWriter()
  const received: Frame[] = []
  const waiters: Array<() => void> = []
  /** Answers by method; a method left out stays unanswered. */
  const answers: Record<string, (frame: Frame) => unknown> = {
    initialize: () => ({
      protocolVersion: 1,
      agentCapabilities: { loadSession: true },
      _meta: { steering: { supported: true } },
    }),
    "session/new": () => ({ sessionId: SESSION_ID }),
    "session/load": () => ({}),
  }
  const send = (frame: Frame) =>
    writer.write(new TextEncoder().encode(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`))
  void (async () => {
    let buffer = ""
    const decoder = new TextDecoder()
    for await (const chunk of toAgent.readable as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true })
      const lines = buffer.split("\n")
      buffer = lines.pop()!
      for (const line of lines) {
        const frame = JSON.parse(line) as Frame
        received.push(frame)
        for (const wake of waiters.splice(0)) wake()
        const answer = frame.method ? answers[frame.method] : undefined
        if (answer && frame.id !== undefined) await send({ id: frame.id, result: answer(frame) })
      }
    }
  })()
  return {
    streams: { output: toAgent.writable, input: toClient.readable } satisfies Pick<
      AcpClientOptions,
      "output" | "input"
    >,
    answers,
    send,
    received,
    update: (update: Record<string, unknown>) =>
      send({ method: "session/update", params: { sessionId: SESSION_ID, update } }),
    /** The first frame matching `match`, received already or later. */
    async next(match: (frame: Frame) => boolean): Promise<Frame> {
      for (;;) {
        const found = received.find(match)
        if (found) return found
        await new Promise<void>(resolve => waiters.push(resolve))
      }
    },
    end: () => writer.close(),
  }
}

const isCall = (method: string) => (frame: Frame) => frame.method === method
const isReplyTo = (id: unknown) => (frame: Frame) => frame.id === id && frame.method === undefined
const text = (value: string) => [{ type: "text", text: value }]

async function collect(iter: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = []
  for await (const evt of iter) out.push(evt)
  return out
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("createAcpClient on the raw ACP v1 wire", () => {
  it("keeps a harness notice (a hook message) out of the reply text", async () => {
    const agent = startRawAgent()
    const client = await createAcpClient(agent.streams)
    expect((await agent.next(isCall("initialize"))).params).toMatchObject({
      clientCapabilities: { session: { notices: {} } },
    })
    const session = await client.newSession({ cwd: "/tmp" })
    const turn = collect(session.prompt({ messages: text("go") as never }))
    const prompt = await agent.next(isCall("session/prompt"))
    const chunk = (value: string) =>
      agent.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } })
    await chunk("All done.")
    await agent.update({ sessionUpdate: "notice", severity: "info", title: "Stop says: check the tests" })
    await agent.update({ sessionUpdate: "notice", severity: "warning", title: "Model fallback", description: "Retried." })
    await agent.update({ sessionUpdate: "notice", severity: "error", title: "" })
    await agent.send({ id: prompt.id, result: { stopReason: "end_turn" } })

    const events = await turn
    expect(events.flatMap(e => (e.kind === "text-delta" ? [e.text] : []))).toEqual(["All done."])
    expect(events.filter(e => e.kind === "notice")).toEqual([
      { kind: "notice", sessionId: SESSION_ID, text: "Stop says: check the tests", severity: "info" },
      { kind: "notice", sessionId: SESSION_ID, text: "Model fallback: Retried.", severity: "warning" },
    ])
  })

  it("initializes with protocol version 1 and opens or resumes a session", async () => {
    const agent = startRawAgent()
    const client = await createAcpClient(agent.streams)
    expect((await agent.next(isCall("initialize"))).params).toMatchObject({ protocolVersion: 1 })

    await client.newSession({ cwd: "/w", meta: { systemPrompt: { append: "x" } } })
    expect((await agent.next(isCall("session/new"))).params).toEqual({
      cwd: "/w",
      mcpServers: [],
      _meta: { systemPrompt: { append: "x" } },
    })

    const resumed = await client.loadSession({ sessionId: "old", cwd: "/w" })
    expect(resumed.sessionId).toBe("old")
    expect((await agent.next(isCall("session/load"))).params).toEqual({
      sessionId: "old",
      cwd: "/w",
      mcpServers: [],
    })
  })

  it("keeps the non-standard usage object of a prompt response", async () => {
    const agent = startRawAgent()
    agent.answers["session/prompt"] = () => ({
      stopReason: "end_turn",
      usage: { inputTokens: 100, outputTokens: 7, cachedReadTokens: 40 },
    })
    const client = await createAcpClient(agent.streams)
    const session = await client.newSession({ cwd: "/w" })
    const events = await collect(session.prompt({ messages: text("go") }))
    expect(events).toEqual([
      expect.objectContaining({ kind: "usage_update", tokensIn: 60, tokensOut: 7, cacheReadTokens: 40 }),
      { kind: "turn-end", sessionId: SESSION_ID, reason: "completed" },
    ])
  })

  it("delivers updates written just before the prompt response, in order, before the turn ends", async () => {
    const agent = startRawAgent()
    const client = await createAcpClient(agent.streams)
    const session = await client.newSession({ cwd: "/w" })
    const turn = collect(session.prompt({ messages: text("go") }))
    const { id } = await agent.next(isCall("session/prompt"))
    const parts = Array.from({ length: 20 }, (_, i) => `${i};`)
    for (const part of parts) {
      void agent.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: part } })
    }
    void agent.send({ id, result: { stopReason: "end_turn" } })
    const events = await turn
    expect(events.map(e => (e.kind === "text-delta" ? e.text : e.kind))).toEqual([...parts, "turn-end"])
  })

  it("steers through _session/steering and cancels with a session/cancel notification", async () => {
    const agent = startRawAgent()
    agent.answers[ACP_STEER_METHOD] = () => ({ outcome: "injected" })
    const client = await createAcpClient(agent.streams)
    const session = await client.newSession({ cwd: "/w" })
    const turn = collect(session.prompt({ messages: text("go") }))
    const { id } = await agent.next(isCall("session/prompt"))

    expect(await session.steer("also this")).toBe("steered")
    expect((await agent.next(isCall(ACP_STEER_METHOD))).params).toEqual({
      sessionId: SESSION_ID,
      prompt: text("also this"),
      _meta: { steering: { idleBehavior: "promptRequired" } },
    })

    await session.cancel()
    const cancel = await agent.next(isCall("session/cancel"))
    expect(cancel).toEqual({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: SESSION_ID } })
    await agent.send({ id, result: { stopReason: "cancelled" } })
    expect((await turn).at(-1)).toMatchObject({ kind: "turn-end", reason: "cancelled" })
  })

  it("holds a permission request without blocking later traffic, then answers it", async () => {
    const agent = startRawAgent()
    const client = await createAcpClient({ ...agent.streams, permissionHold: true })
    const session = await client.newSession({ cwd: "/w" })
    const turn = session.prompt({ messages: text("go") })[Symbol.asyncIterator]()
    await agent.next(isCall("session/prompt"))
    await agent.send({
      id: "p1",
      method: "session/request_permission",
      params: {
        sessionId: SESSION_ID,
        toolCall: { toolCallId: "t1", title: "Bash", rawInput: { command: "ls" } },
        options: [{ optionId: "ok", name: "Allow", kind: "allow_once" }],
      },
    })
    const held = (await turn.next()).value as Extract<StreamEvent, { kind: "agent-prompt" }>
    expect(held).toMatchObject({ kind: "agent-prompt", toolName: "Bash", rawInput: { command: "ls" } })

    await agent.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "waiting" } })
    expect((await turn.next()).value).toMatchObject({ kind: "text-delta", text: "waiting" })
    expect(agent.received.some(isReplyTo("p1"))).toBe(false)

    expect(client.respondPermission(held.toolCallId, { optionId: "ok" })).toBe(true)
    expect(await agent.next(isReplyTo("p1"))).toMatchObject({
      result: { outcome: { outcome: "selected", optionId: "ok" } },
    })
  })

  it("ignores unknown notifications and update kinds, and keeps the connection usable", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {})
    const agent = startRawAgent()
    const client = await createAcpClient(agent.streams)
    const session = await client.newSession({ cwd: "/w" })
    const outOfTurn: StreamEvent[] = []
    session.onOutOfTurnEvent(evt => outOfTurn.push(evt))
    await agent.send({ method: "_vendor/ping", params: { a: 1 } })
    await agent.send({ method: "elicitation/complete", params: { elicitationId: "e1" } })
    await agent.update({ sessionUpdate: "not_a_kind", foo: 1 })
    expect(quiet.mock.calls.flat().join(" ")).not.toContain("_vendor/ping")
    await agent.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "alive" } })
    await vi.waitFor(() => expect(outOfTurn).toHaveLength(1))
    expect(outOfTurn[0]).toMatchObject({ kind: "text-delta", text: "alive" })
    expect(client.isConnected()).toBe(true)
  })

  it("routes only extension traffic to extMethod / extNotification", async () => {
    const agent = startRawAgent()
    const extNotification = vi.fn()
    const extMethod = vi.fn(async () => ({ pong: true }))
    await createAcpClient({ ...agent.streams, handlers: { extMethod, extNotification } })
    await agent.send({ method: "elicitation/complete", params: { elicitationId: "e1" } })
    await agent.send({ method: "_vendor/ping", params: { a: 1 } })
    await agent.send({ id: "x1", method: "_vendor/call", params: { b: 2 } })
    expect(await agent.next(isReplyTo("x1"))).toMatchObject({ result: { pong: true } })
    expect(extMethod.mock.calls).toEqual([["_vendor/call", { b: 2 }]])
    expect(extNotification.mock.calls).toEqual([["_vendor/ping", { a: 1 }]])
  })

  it("answers an unknown request with method not found, and an empty fs write with {}", async () => {
    const agent = startRawAgent()
    await createAcpClient({ ...agent.streams, handlers: { writeTextFile: async () => {} } })
    await agent.send({ id: "u1", method: "_vendor/unknown", params: {} })
    expect(await agent.next(isReplyTo("u1"))).toMatchObject({ error: { code: -32601 } })
    await agent.send({
      id: "w1",
      method: "fs/write_text_file",
      params: { sessionId: SESSION_ID, path: "/w/a", content: "x" },
    })
    expect(await agent.next(isReplyTo("w1"))).toEqual({ jsonrpc: "2.0", id: "w1", result: {} })
  })

  it("reports the agent's stream ending: disconnect fires, the turn errors, later calls reject", async () => {
    const agent = startRawAgent()
    const client = await createAcpClient(agent.streams)
    const session = await client.newSession({ cwd: "/w" })
    const onDisconnect = vi.fn()
    client.onDisconnect(onDisconnect)
    const turn = collect(session.prompt({ messages: text("go") }))
    await agent.next(isCall("session/prompt"))
    await agent.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "last" } })
    await agent.end()
    expect(await turn).toEqual([
      { kind: "text-delta", sessionId: SESSION_ID, text: "last" },
      { kind: "error", sessionId: SESSION_ID, error: { message: "ACP connection closed" } },
    ])
    expect(client.isConnected()).toBe(false)
    expect(onDisconnect).toHaveBeenCalledTimes(1)
    expect(onDisconnect.mock.calls[0]![0]).toMatchObject({ message: "ACP connection closed" })
    await expect(client.newSession({ cwd: "/w" })).rejects.toThrow("ACP connection closed")
  })
})
