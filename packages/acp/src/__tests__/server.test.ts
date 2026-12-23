import { describe, it, expect, vi } from "vitest"

import { createAcpServer, type AcpServerOptions, type AcpServerSessionContext } from "../server/index.js"

type Frame = Record<string, unknown> & { id?: unknown; method?: string }

/** `createAcpServer` driven by hand-written JSON-RPC frames, no SDK client. */
function startServer(options: Pick<AcpServerOptions, "onPrompt" | "onCancel">) {
  const toServer = new TransformStream<Uint8Array, Uint8Array>()
  const toClient = new TransformStream<Uint8Array, Uint8Array>()
  const { connection, close } = createAcpServer({
    handle: {} as AcpServerOptions["handle"],
    output: toClient.writable,
    input: toServer.readable,
    ...options,
  })
  const writer = toServer.writable.getWriter()
  const received: Frame[] = []
  void (async () => {
    let buffer = ""
    const decoder = new TextDecoder()
    for await (const chunk of toClient.readable as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true })
      const lines = buffer.split("\n")
      buffer = lines.pop()!
      received.push(...lines.map(line => JSON.parse(line) as Frame))
    }
  })()
  return {
    connection,
    close,
    received,
    endInput: () => writer.close(),
    send: (frame: Frame) =>
      writer.write(new TextEncoder().encode(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`)),
  }
}

/** An `onPrompt` that stays pending until the test calls its `finish()`. */
function pendingPrompts() {
  const running: { ctx: AcpServerSessionContext; finish: () => void }[] = []
  return {
    running,
    onPrompt: (_params: unknown, ctx: AcpServerSessionContext) =>
      new Promise<unknown>(resolve => {
        running.push({ ctx, finish: () => resolve({ stopReason: "end_turn" }) })
      }),
    aborted: () => running.map(({ ctx }) => ctx.signal.aborted),
  }
}

const PROMPT = { sessionId: "s1", prompt: [{ type: "text", text: "hi" }] }

describe("createAcpServer", () => {
  it("runs onPrompt, sends its updates, then the response, without requiring initialize", async () => {
    const update = {
      sessionId: "s1",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "yo" } },
    }
    const server = startServer({
      async onPrompt(params, ctx) {
        expect(params).toEqual(PROMPT)
        expect(ctx.sessionId).toBe("s1")
        await ctx.sendUpdate(update)
        return { stopReason: "end_turn" }
      },
    })
    await server.send({ id: 1, method: "session/prompt", params: PROMPT })
    await vi.waitFor(() => expect(server.received).toHaveLength(2))
    expect(server.received).toEqual([
      { jsonrpc: "2.0", method: "session/update", params: update },
      { jsonrpc: "2.0", id: 1, result: { stopReason: "end_turn" } },
    ])
  })

  it("forwards session/cancel and reports a missing onPrompt as an internal error", async () => {
    const onCancel = vi.fn(async () => {})
    const server = startServer({ onCancel })
    await server.send({ method: "session/cancel", params: { sessionId: "s1" } })
    await server.send({ id: 1, method: "session/prompt", params: PROMPT })
    await vi.waitFor(() => expect(server.received).toHaveLength(1))
    expect(onCancel.mock.calls).toEqual([["s1"]])
    expect(server.received).toMatchObject([
      { id: 1, error: { code: -32603, data: { details: "AcpServer.prompt: no onPrompt handler configured" } } },
    ])
  })

  it.each([
    ["initialize", { protocolVersion: 1 }],
    ["authenticate", { methodId: "m" }],
    ["session/new", { cwd: "/tmp", mcpServers: [] }],
    ["session/load", { sessionId: "s1", cwd: "/tmp", mcpServers: [] }],
  ])("answers the unimplemented %s with method not found, and still serves prompts", async (method, params) => {
    const server = startServer({ onPrompt: async () => ({ stopReason: "end_turn" }) })
    await server.send({ id: 1, method, params })
    await vi.waitFor(() => expect(server.received).toHaveLength(1))
    await server.send({ id: 2, method: "session/prompt", params: PROMPT })
    await vi.waitFor(() => expect(server.received).toHaveLength(2))
    expect(server.received).toMatchObject([
      { id: 1, error: { code: -32601 } },
      { id: 2, result: { stopReason: "end_turn" } },
    ])
  })

  it("aborts every running prompt of the cancelled session only, before calling onCancel", async () => {
    const prompts = pendingPrompts()
    const abortedAtCancel: boolean[][] = []
    const onCancel = vi.fn(async () => {
      abortedAtCancel.push(prompts.aborted())
    })
    const server = startServer({ onPrompt: prompts.onPrompt, onCancel })
    await server.send({ id: 1, method: "session/prompt", params: PROMPT })
    await server.send({ id: 2, method: "session/prompt", params: { ...PROMPT, sessionId: "s2" } })
    await server.send({ id: 3, method: "session/prompt", params: PROMPT })
    await vi.waitFor(() => expect(prompts.running).toHaveLength(3))
    await server.send({ method: "session/cancel", params: { sessionId: "s1" } })
    await vi.waitFor(() => expect(onCancel.mock.calls).toEqual([["s1"]]))
    expect(abortedAtCancel).toEqual([[true, false, true]])
  })

  it("aborts the running prompt when no onCancel is configured, and still sends its response", async () => {
    const server = startServer({
      onPrompt: (_params, ctx) =>
        new Promise(resolve => {
          ctx.signal.addEventListener("abort", () => resolve({ stopReason: "cancelled" }))
        }),
    })
    await server.send({ id: 1, method: "session/prompt", params: PROMPT })
    await server.send({ method: "session/cancel", params: { sessionId: "s1" } })
    await vi.waitFor(() => expect(server.received).toHaveLength(1))
    expect(server.received).toMatchObject([{ id: 1, result: { stopReason: "cancelled" } }])
  })

  it("leaves a finished prompt's signal alone when its session is cancelled later", async () => {
    const prompts = pendingPrompts()
    const server = startServer({ onPrompt: prompts.onPrompt })
    await server.send({ id: 1, method: "session/prompt", params: PROMPT })
    await vi.waitFor(() => expect(prompts.running).toHaveLength(1))
    prompts.running[0]!.finish()
    await vi.waitFor(() => expect(server.received).toHaveLength(1))
    await server.send({ id: 2, method: "session/prompt", params: PROMPT })
    await vi.waitFor(() => expect(prompts.running).toHaveLength(2))
    await server.send({ method: "session/cancel", params: { sessionId: "s1" } })
    await vi.waitFor(() => expect(prompts.aborted()).toEqual([false, true]))
  })

  it("aborts only the request named by $/cancel_request, not the session's other prompt", async () => {
    const prompts = pendingPrompts()
    const onCancel = vi.fn(async () => {})
    const server = startServer({ onPrompt: prompts.onPrompt, onCancel })
    await server.send({ id: 1, method: "session/prompt", params: PROMPT })
    await server.send({ id: 2, method: "session/prompt", params: PROMPT })
    await vi.waitFor(() => expect(prompts.running).toHaveLength(2))
    await server.send({ method: "$/cancel_request", params: { requestId: 1 } })
    await vi.waitFor(() => expect(prompts.aborted()).toEqual([true, false]))
    prompts.running[1]!.finish()
    await vi.waitFor(() => expect(server.received).toHaveLength(1))
    expect(server.received).toMatchObject([{ id: 2, result: { stopReason: "end_turn" } }])
    expect(prompts.aborted()).toEqual([true, false])
    expect(onCancel).not.toHaveBeenCalled()
  })

  it("close() ends the connection and aborts the running prompts of every session", async () => {
    const prompts = pendingPrompts()
    const onCancel = vi.fn(async () => {})
    const server = startServer({ onPrompt: prompts.onPrompt, onCancel })
    await server.send({ id: 1, method: "session/prompt", params: PROMPT })
    await server.send({ id: 2, method: "session/prompt", params: { ...PROMPT, sessionId: "s2" } })
    await vi.waitFor(() => expect(prompts.running).toHaveLength(2))
    await server.close()
    expect(server.connection.signal.aborted).toBe(true)
    expect(prompts.aborted()).toEqual([true, true])
    expect(onCancel).not.toHaveBeenCalled()
    await expect(prompts.running[0]!.ctx.sendUpdate({})).rejects.toThrow("ACP connection closed")
    await expect(server.send({ id: 3, method: "session/prompt", params: PROMPT })).rejects.toThrow(
      "ACP connection closed",
    )
    await server.close()
    expect(server.received).toEqual([])
  })

  it("aborts the running prompt when the client disconnects", async () => {
    const prompts = pendingPrompts()
    const server = startServer({ onPrompt: prompts.onPrompt })
    await server.send({ id: 1, method: "session/prompt", params: PROMPT })
    await vi.waitFor(() => expect(prompts.running).toHaveLength(1))
    await server.endInput()
    await vi.waitFor(() => expect(prompts.aborted()).toEqual([true]))
  })
})
