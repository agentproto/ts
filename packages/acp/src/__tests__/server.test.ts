import { describe, it, expect, vi } from "vitest"

import { createAcpServer, type AcpServerOptions } from "../server/index.js"

type Frame = Record<string, unknown> & { id?: unknown; method?: string }

/** `createAcpServer` driven by hand-written JSON-RPC frames, no SDK client. */
function startServer(options: Pick<AcpServerOptions, "onPrompt" | "onCancel">) {
  const toServer = new TransformStream<Uint8Array, Uint8Array>()
  const toClient = new TransformStream<Uint8Array, Uint8Array>()
  createAcpServer({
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
    received,
    send: (frame: Frame) =>
      writer.write(new TextEncoder().encode(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`)),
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
})
