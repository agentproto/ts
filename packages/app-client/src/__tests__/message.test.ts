/** `sendMessage` / `canDraftMessage` against a simulated host bridge. */

import { afterEach, describe, expect, it, vi } from "vitest"

import { connectMcpApp, McpMessageError, type McpAppBridge } from "../index.js"

afterEach(() => {
  delete window.McpApp
})

function host(caps: unknown, extra: Partial<McpAppBridge> = {}) {
  const sendMessage = vi.fn((_params: unknown) => Promise.resolve({}))
  window.McpApp = {
    connect: () =>
      Promise.resolve({ sendMessage, getHostCapabilities: () => caps, ...extra } as unknown as McpAppBridge),
  }
  return sendMessage
}

describe("canDraftMessage", () => {
  it("is true for flat capability keys", async () => {
    host({ "openai/message.draft": true, "openai/messageDraft.targets": ["visible", "active"] })
    expect((await connectMcpApp()).canDraftMessage()).toBe(true)
  })
  it("is true for nested capabilities", async () => {
    host({ "openai/message": { draft: true }, "openai/messageDraft": { targets: ["visible"] } })
    expect((await connectMcpApp()).canDraftMessage()).toBe(true)
  })
  it("is false without the capability, with empty targets, or without caps", async () => {
    host({})
    expect((await connectMcpApp()).canDraftMessage()).toBe(false)
    host({ "openai/message.draft": true, "openai/messageDraft.targets": [] })
    expect((await connectMcpApp()).canDraftMessage()).toBe(false)
    host(undefined)
    expect((await connectMcpApp()).canDraftMessage()).toBe(false)
  })
  it("is false in standalone mode", async () => {
    expect((await connectMcpApp()).canDraftMessage()).toBe(false)
  })
})

describe("sendMessage", () => {
  it("drafts with send:false when preferred and supported", async () => {
    const send = host({ "openai/message.draft": true })
    const conn = await connectMcpApp()
    await expect(conn.sendMessage("hello", { preferDraft: true })).resolves.toBe("draft")
    expect(send).toHaveBeenCalledWith({
      content: [{ type: "text", text: "hello" }],
      _meta: { "openai/message": { send: false } },
    })
  })
  it("sends when preferDraft is set but the host cannot draft", async () => {
    const send = host({})
    const conn = await connectMcpApp()
    await expect(conn.sendMessage("hello", { preferDraft: true })).resolves.toBe("send")
    expect(send).toHaveBeenCalledWith({ content: [{ type: "text", text: "hello" }] })
  })
  it("sends by default even on a drafting host", async () => {
    const send = host({ "openai/message.draft": true })
    const conn = await connectMcpApp()
    await expect(conn.sendMessage("hello")).resolves.toBe("send")
    expect(send.mock.calls[0]?.[0]).not.toHaveProperty("_meta")
  })
  it("rejects over-limit text before calling the host", async () => {
    const send = host({})
    const conn = await connectMcpApp({ maxMessageLength: 5 })
    await expect(conn.sendMessage("123456")).rejects.toMatchObject({
      name: "McpMessageError",
      reason: "too-long",
      length: 6,
      limit: 5,
    })
    expect(send).not.toHaveBeenCalled()
  })
  it("accepts exactly the default limit and rejects one more", async () => {
    host({})
    const conn = await connectMcpApp()
    await expect(conn.sendMessage("a".repeat(8000))).resolves.toBe("send")
    await expect(conn.sendMessage("a".repeat(8001))).rejects.toBeInstanceOf(McpMessageError)
  })
  it("reports unsupported before validating text when the bridge cannot send", async () => {
    window.McpApp = { connect: () => Promise.resolve({} as McpAppBridge) }
    await expect((await connectMcpApp()).sendMessage("")).rejects.toMatchObject({ reason: "unsupported" })
  })
  it("falls back to the default limit for an invalid maxMessageLength", async () => {
    host({})
    for (const bad of [0, -3, 1.5, Number.NaN]) {
      const conn = await connectMcpApp({ maxMessageLength: bad })
      await expect(conn.sendMessage("hello")).resolves.toBe("send")
    }
  })
  it("rejects empty text", async () => {
    host({})
    await expect((await connectMcpApp()).sendMessage("  ")).rejects.toMatchObject({ reason: "empty", length: 2 })
  })
  it("rejects when the bridge has no sendMessage, and in standalone mode", async () => {
    window.McpApp = { connect: () => Promise.resolve({} as McpAppBridge) }
    await expect((await connectMcpApp()).sendMessage("x")).rejects.toMatchObject({ reason: "unsupported" })
    delete window.McpApp
    await expect((await connectMcpApp()).sendMessage("x")).rejects.toMatchObject({ reason: "unsupported" })
  })
  it("propagates a host refusal", async () => {
    host({}, { sendMessage: () => Promise.reject(new Error("declined")) })
    await expect((await connectMcpApp()).sendMessage("x")).rejects.toThrow("declined")
  })
})
