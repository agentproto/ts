/**
 * Tests for the `transmit_message` MCP tool (orchestration-tools.ts WP2):
 * sends via `sendOutbound` (agentpush uses `send_message`, telegram uses
 * direct Bot API POST) and, by default, upserts a TransmitterBinding so
 * future inbound replies from the contact route into `sessionId`.
 */

import { describe, it, expect, vi } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import { registerOrchestrationTools } from "../orchestration/orchestration-tools.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { createEventRing } from "../event-ring.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import type { SessionsRegistry } from "../sessions/sessions.js"
import type { McpProxyRegistry } from "../mcp/proxy.js"
import type { ProxyCallOutcome } from "../mcp/proxy.js"
import type { TransmitterBinding, TransmitterBindingStore } from "../messaging/transmitter-bindings.js"
import type { TelegramBotCredsStore } from "../messaging/telegram-bot-creds.js"
import { readFile } from "node:fs/promises"

vi.mock("node:fs/promises", () => ({ readFile: vi.fn() }))

function makeMockTelegramCreds(readValue: { token: string } | null): TelegramBotCredsStore {
  return {
    read: vi.fn().mockResolvedValue(readValue),
    write: vi.fn(),
    exists: vi.fn().mockResolvedValue(readValue !== null),
  }
}

interface ToolResult {
  isError?: boolean
  content?: Array<{ type: string; text?: string }>
}

function textOf(res: ToolResult): string {
  return res.content?.find(c => c.type === "text")?.text ?? ""
}

/** Minimal in-memory TransmitterBindingStore satisfying the frozen WP1 interface. */
function makeBindingStore(): TransmitterBindingStore {
  const map = new Map<string, TransmitterBinding>()
  const key = (alias: string, source: string, contactRef: string): string =>
    `${alias}:${source}:${contactRef}`

  return {
    get: (alias, source, contactRef) => map.get(key(alias, source, contactRef)),
    upsert: b => {
      const binding: TransmitterBinding = { ...b, lastSeenTs: b.lastSeenTs ?? 0 }
      map.set(key(b.alias, b.source, b.contactRef), binding)
      return binding
    },
    remove: (alias, source, contactRef) => map.delete(key(alias, source, contactRef)),
    list: () => Array.from(map.values()),
  }
}

async function connectTools(
  registry: SessionsRegistry,
  mcpProxy: McpProxyRegistry,
  bindingStore: TransmitterBindingStore,
  telegramCreds?: TelegramBotCredsStore,
  caller?: { callerScope?: { ownerSessionId?: string }; callerSessionId?: string },
): Promise<Client> {
  const server = new McpServer({ name: "transmit-message-test-server", version: "0.0.0" })
  registerOrchestrationTools(server, {
    registry,
    sessionEvents: createSessionEventBus(),
    eventRing: createEventRing(),
    mcpProxy,
    bindingStore,
    telegramCreds,
    ...caller,
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "transmit-message-test-client", version: "0.0.0" })
  await client.connect(clientTransport)
  return client
}

/** Wraps a payload the way a real MCP `tools/call` result does — a JSON text
 *  content block, no `structuredContent` — matching what agentpush's server
 *  actually returns. */
function mcpTextResult(payload: unknown): ProxyCallOutcome {
  return { ok: true, result: { content: [{ type: "text", text: JSON.stringify(payload) }] } }
}

describe("transmit_message", () => {
  it("agentpush provider calls send_message, binds by default, and surfaces message_id", async () => {
    const callTool = vi.fn(
      async (): Promise<ProxyCallOutcome> => mcpTextResult({ status: "sent", message_id: "msg-1" }),
    )
    const mcpProxy = { callTool } as unknown as McpProxyRegistry
    const bindingStore = makeBindingStore()
    const registry = createSessionsRegistry({ persist: false })

    const client = await connectTools(registry, mcpProxy, bindingStore)

    const res = (await client.callTool({
      name: "transmit_message",
      arguments: {
        provider: "agentpush",
        alias: "agentpush",
        source: "+33600000000",
        contact_ref: "alice",
        text: "hello alice",
        sessionId: "sess_1",
      },
    })) as ToolResult

    expect(res.isError).toBeFalsy()
    expect(callTool).toHaveBeenCalledWith("agentpush", "send_message", {
      to: { channel: "+33600000000", address: "alice" },
      content: { text: "hello alice" },
    })
    expect(JSON.parse(textOf(res))).toEqual({ sent: true, bound: true, message_id: "msg-1" })

    const binding = bindingStore.get("agentpush", "+33600000000", "alice")
    expect(binding).toMatchObject({
      alias: "agentpush",
      source: "+33600000000",
      contactRef: "alice",
      sessionId: "sess_1",
      mode: "route-or-spawn",
      provider: "agentpush",
    })
  })

  it("carries the caller scope owner as the imported-call context", async () => {
    const callTool = vi.fn(
      async (): Promise<ProxyCallOutcome> => mcpTextResult({ status: "sent", message_id: "msg-ctx" }),
    )
    const mcpProxy = { callTool } as unknown as McpProxyRegistry
    const bindingStore = makeBindingStore()
    const registry = createSessionsRegistry({ persist: false })

    const client = await connectTools(registry, mcpProxy, bindingStore, undefined, {
      callerScope: { ownerSessionId: "sess_owner" },
      callerSessionId: "sess_claim",
    })

    await client.callTool({
      name: "transmit_message",
      arguments: {
        provider: "agentpush",
        alias: "agentpush",
        source: "+33600000000",
        contact_ref: "alice",
        text: "hello alice",
        sessionId: "sess_1",
      },
    })

    expect(callTool).toHaveBeenCalledWith(
      "agentpush",
      "send_message",
      expect.anything(),
      { callerSessionId: "sess_owner" },
    )
  })

  it("falls back to the callerSessionId claim when there is no scope owner", async () => {
    const callTool = vi.fn(
      async (): Promise<ProxyCallOutcome> => mcpTextResult({ status: "sent", message_id: "msg-ctx" }),
    )
    const mcpProxy = { callTool } as unknown as McpProxyRegistry
    const bindingStore = makeBindingStore()
    const registry = createSessionsRegistry({ persist: false })

    const client = await connectTools(registry, mcpProxy, bindingStore, undefined, {
      callerSessionId: "sess_claim",
    })

    await client.callTool({
      name: "transmit_message",
      arguments: {
        provider: "agentpush",
        alias: "agentpush",
        source: "+33600000000",
        contact_ref: "alice",
        text: "hello alice",
        sessionId: "sess_1",
      },
    })

    expect(callTool).toHaveBeenCalledWith(
      "agentpush",
      "send_message",
      expect.anything(),
      { callerSessionId: "sess_claim" },
    )
  })

  it("agentpush blocked status is reported as sent:false with blocked_reason/suggestion and does not bind", async () => {
    // The exact body agentpush returned (HTTP 200) for the WhatsApp send that
    // never arrived — proven in prod 2026-09-17.
    const callTool = vi.fn(
      async (): Promise<ProxyCallOutcome> =>
        mcpTextResult({
          status: "blocked",
          blocked_reason: "session_expired",
          suggestion:
            "La fenêtre de session WhatsApp 24h est expirée ou absente. Utilisez un template approuvé pour initier la conversation.",
        }),
    )
    const mcpProxy = { callTool } as unknown as McpProxyRegistry
    const bindingStore = makeBindingStore()
    const registry = createSessionsRegistry({ persist: false })

    const client = await connectTools(registry, mcpProxy, bindingStore)

    const res = (await client.callTool({
      name: "transmit_message",
      arguments: {
        provider: "agentpush",
        alias: "agentpush-prod",
        source: "whatsapp",
        contact_ref: "+33679942048",
        text: "hello",
        sessionId: "sess_blocked",
      },
    })) as ToolResult

    expect(res.isError).toBe(true)
    expect(JSON.parse(textOf(res))).toEqual({
      sent: false,
      bound: false,
      error: "session_expired",
      blocked_reason: "session_expired",
      suggestion:
        "La fenêtre de session WhatsApp 24h est expirée ou absente. Utilisez un template approuvé pour initier la conversation.",
    })
    expect(bindingStore.get("agentpush-prod", "whatsapp", "+33679942048")).toBeUndefined()
  })

  it("agentpush provider uploads attachments and sends media", async () => {
    vi.mocked(readFile).mockResolvedValue(Buffer.from("fake-bytes"))

    const callTool = vi.fn(
      async (_alias: string, tool: string): Promise<ProxyCallOutcome> => {
        if (tool === "upload_media") {
          return mcpTextResult({ media_id: "media-789", url: "https://example.com/x" })
        }
        if (tool === "send_message") {
          return mcpTextResult({ status: "sent", message_id: "msg-789" })
        }
        return { ok: false, error: "unexpected tool" }
      },
    )
    const mcpProxy = { callTool } as unknown as McpProxyRegistry
    const bindingStore = makeBindingStore()
    const registry = createSessionsRegistry({ persist: false })

    const client = await connectTools(registry, mcpProxy, bindingStore)

    const res = (await client.callTool({
      name: "transmit_message",
      arguments: {
        provider: "agentpush",
        alias: "agentpush",
        source: "telegram",
        contact_ref: "alice",
        text: "photo attached",
        attachments: [{ type: "photo", path: "/tmp/photo.jpg", caption: "my photo" }],
        sessionId: "sess_media",
      },
    })) as ToolResult

    expect(res.isError).toBeFalsy()
    expect(callTool).toHaveBeenCalledWith("agentpush", "upload_media", {
      channel: "telegram",
      type: "image",
      data: Buffer.from("fake-bytes").toString("base64"),
      filename: "photo.jpg",
      mimeType: "image/jpeg",
    })
    expect(callTool).toHaveBeenCalledWith("agentpush", "send_message", {
      to: { channel: "telegram", address: "alice" },
      content: {
        text: "photo attached",
        media: [
          {
            type: "image",
            providerMediaId: "media-789",
            filename: "photo.jpg",
            mimeType: "image/jpeg",
            caption: "my photo",
          },
        ],
      },
    })
    expect(JSON.parse(textOf(res))).toEqual({ sent: true, bound: true, message_id: "msg-789" })
  })

  it("agentpush provider defaults when provider omitted", async () => {
    const callTool = vi.fn(
      async (): Promise<ProxyCallOutcome> => mcpTextResult({ status: "sent", message_id: "msg-default" }),
    )
    const mcpProxy = { callTool } as unknown as McpProxyRegistry
    const bindingStore = makeBindingStore()
    const registry = createSessionsRegistry({ persist: false })

    const client = await connectTools(registry, mcpProxy, bindingStore)

    const res = (await client.callTool({
      name: "transmit_message",
      arguments: {
        alias: "agentpush",
        source: "+33600000000",
        contact_ref: "alice",
        text: "hello alice",
        sessionId: "sess_1",
      },
    })) as ToolResult

    expect(res.isError).toBeFalsy()
    expect(callTool).toHaveBeenCalledWith("agentpush", "send_message", {
      to: { channel: "+33600000000", address: "alice" },
      content: { text: "hello alice" },
    })

    const binding = bindingStore.get("agentpush", "+33600000000", "alice")
    expect(binding?.provider).toBe("agentpush")
  })

  it("agentpush provider requires alias", async () => {
    const callTool = vi.fn(
      async (): Promise<ProxyCallOutcome> => mcpTextResult({ status: "sent", message_id: "unused" }),
    )
    const mcpProxy = { callTool } as unknown as McpProxyRegistry
    const bindingStore = makeBindingStore()
    const registry = createSessionsRegistry({ persist: false })

    const client = await connectTools(registry, mcpProxy, bindingStore)

    const res = (await client.callTool({
      name: "transmit_message",
      arguments: {
        provider: "agentpush",
        source: "+33600000000",
        contact_ref: "alice",
        text: "hello alice",
        sessionId: "sess_1",
      },
    })) as ToolResult

    expect(res.isError).toBe(true)
    expect(JSON.parse(textOf(res))).toMatchObject({
      sent: false,
      error: expect.stringContaining("alias required"),
    })
    expect(callTool).not.toHaveBeenCalled()
  })

  it("telegram provider sends via Bot API and binds by default", async () => {
    const globalFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, result: { message_id: 42 } }),
    } as unknown as Response)
    vi.stubGlobal("fetch", globalFetch)

    const telegramCreds = makeMockTelegramCreds({ token: "test-token-123" })
    const callTool = vi.fn()
    const mcpProxy = { callTool } as unknown as McpProxyRegistry
    const bindingStore = makeBindingStore()
    const registry = createSessionsRegistry({ persist: false })

    const client = await connectTools(registry, mcpProxy, bindingStore, telegramCreds)

    const res = (await client.callTool({
      name: "transmit_message",
      arguments: {
        provider: "telegram",
        source: "123456789",
        contact_ref: "123456789",
        text: "hello from telegram",
        sessionId: "sess_tg",
      },
    })) as ToolResult

    expect(res.isError).toBeFalsy()
    expect(telegramCreds.read).toHaveBeenCalledWith("default")
    expect(globalFetch).toHaveBeenCalledWith(
      "https://api.telegram.org/bottest-token-123/sendMessage",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: "123456789",
          text: "hello from telegram",
          parse_mode: "MarkdownV2",
        }),
      },
    )
    expect(callTool).not.toHaveBeenCalled()
    expect(JSON.parse(textOf(res))).toEqual({ sent: true, bound: true, message_id: "42" })

    const binding = bindingStore.get("default", "123456789", "123456789")
    expect(binding).toMatchObject({
      alias: "default",
      source: "123456789",
      contactRef: "123456789",
      sessionId: "sess_tg",
      mode: "route-or-spawn",
      provider: "telegram",
    })

    vi.unstubAllGlobals()
  })

  it("telegram provider uses custom alias for token selection", async () => {
    const globalFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, result: { message_id: 99 } }),
    } as unknown as Response)
    vi.stubGlobal("fetch", globalFetch)

    const telegramCreds = makeMockTelegramCreds({ token: "custom-token" })
    const mcpProxy = { callTool: vi.fn() } as unknown as McpProxyRegistry
    const bindingStore = makeBindingStore()
    const registry = createSessionsRegistry({ persist: false })

    const client = await connectTools(registry, mcpProxy, bindingStore, telegramCreds)

    const res = (await client.callTool({
      name: "transmit_message",
      arguments: {
        provider: "telegram",
        alias: "mybot",
        source: "987654321",
        contact_ref: "987654321",
        text: "hi",
        sessionId: "sess_tg2",
      },
    })) as ToolResult

    expect(res.isError).toBeFalsy()
    expect(telegramCreds.read).toHaveBeenCalledWith("mybot")
    expect(globalFetch).toHaveBeenCalledWith(
      "https://api.telegram.org/botcustom-token/sendMessage",
      expect.any(Object),
    )

    const binding = bindingStore.get("mybot", "987654321", "987654321")
    expect(binding?.provider).toBe("telegram")

    vi.unstubAllGlobals()
  })

  it("telegram provider surfaces an HTTP-200 ok:false reply as sent:false, not sent:true, and does not bind", async () => {
    const globalFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ ok: false, error_code: 400, description: "Bad Request: chat not found" }),
    } as unknown as Response)
    vi.stubGlobal("fetch", globalFetch)

    const telegramCreds = makeMockTelegramCreds({ token: "test-token-123" })
    const mcpProxy = { callTool: vi.fn() } as unknown as McpProxyRegistry
    const bindingStore = makeBindingStore()
    const registry = createSessionsRegistry({ persist: false })

    const client = await connectTools(registry, mcpProxy, bindingStore, telegramCreds)

    const res = (await client.callTool({
      name: "transmit_message",
      arguments: {
        provider: "telegram",
        source: "000",
        contact_ref: "000",
        text: "hi",
        sessionId: "sess_tg_fail",
      },
    })) as ToolResult

    expect(res.isError).toBe(true)
    expect(JSON.parse(textOf(res))).toMatchObject({
      sent: false,
      bound: false,
      error: expect.stringContaining("Bad Request: chat not found"),
    })
    expect(bindingStore.get("default", "000", "000")).toBeUndefined()

    vi.unstubAllGlobals()
  })

  it("telegram provider surfaces missing creds as error", async () => {
    const mcpProxy = { callTool: vi.fn() } as unknown as McpProxyRegistry
    const bindingStore = makeBindingStore()
    const registry = createSessionsRegistry({ persist: false })

    const client = await connectTools(registry, mcpProxy, bindingStore)

    const res = (await client.callTool({
      name: "transmit_message",
      arguments: {
        provider: "telegram",
        source: "123",
        contact_ref: "123",
        text: "hi",
        sessionId: "sess_tg",
      },
    })) as ToolResult

    expect(res.isError).toBe(true)
    expect(JSON.parse(textOf(res))).toMatchObject({
      sent: false,
      error: "telegram_creds_not_configured",
    })
  })

  it("bind:false sends without upserting a binding", async () => {
    const callTool = vi.fn(
      async (): Promise<ProxyCallOutcome> => mcpTextResult({ status: "sent", message_id: "msg-2" }),
    )
    const mcpProxy = { callTool } as unknown as McpProxyRegistry
    const bindingStore = makeBindingStore()
    const registry = createSessionsRegistry({ persist: false })

    const client = await connectTools(registry, mcpProxy, bindingStore)

    const res = (await client.callTool({
      name: "transmit_message",
      arguments: {
        alias: "agentpush",
        source: "+33600000000",
        contact_ref: "bob",
        text: "hi bob",
        sessionId: "sess_2",
        bind: false,
      },
    })) as ToolResult

    expect(res.isError).toBeFalsy()
    expect(JSON.parse(textOf(res))).toEqual({ sent: true, bound: false, message_id: "msg-2" })
    expect(bindingStore.get("agentpush", "+33600000000", "bob")).toBeUndefined()
  })

  it("bind:false sends without a sessionId (fire-and-forget, no binding)", async () => {
    const callTool = vi.fn(
      async (): Promise<ProxyCallOutcome> => mcpTextResult({ status: "sent", message_id: "msg-nosess" }),
    )
    const mcpProxy = { callTool } as unknown as McpProxyRegistry
    const bindingStore = makeBindingStore()
    const registry = createSessionsRegistry({ persist: false })

    const client = await connectTools(registry, mcpProxy, bindingStore)

    const res = (await client.callTool({
      name: "transmit_message",
      arguments: {
        alias: "agentpush",
        source: "+33600000000",
        contact_ref: "dave",
        text: "hi dave",
        bind: false,
      },
    })) as ToolResult

    expect(res.isError).toBeFalsy()
    expect(JSON.parse(textOf(res))).toEqual({ sent: true, bound: false, message_id: "msg-nosess" })
    expect(bindingStore.get("agentpush", "+33600000000", "dave")).toBeUndefined()
  })

  it("default bind without a sessionId is refused before sending", async () => {
    const callTool = vi.fn(
      async (): Promise<ProxyCallOutcome> => mcpTextResult({ status: "sent", message_id: "never" }),
    )
    const mcpProxy = { callTool } as unknown as McpProxyRegistry
    const bindingStore = makeBindingStore()
    const registry = createSessionsRegistry({ persist: false })

    const client = await connectTools(registry, mcpProxy, bindingStore)

    const res = (await client.callTool({
      name: "transmit_message",
      arguments: {
        alias: "agentpush",
        source: "+33600000000",
        contact_ref: "erin",
        text: "hi erin",
      },
    })) as ToolResult

    expect(res.isError).toBe(true)
    expect(JSON.parse(textOf(res))).toMatchObject({ sent: false, bound: false, error: expect.stringContaining("sessionId required") })
    expect(callTool).not.toHaveBeenCalled()
    expect(bindingStore.get("agentpush", "+33600000000", "erin")).toBeUndefined()
  })

  it("surfaces a send failure as an error without binding", async () => {
    const callTool = vi.fn(
      async (): Promise<ProxyCallOutcome> => ({ ok: false, error: "upstream down" }),
    )
    const mcpProxy = { callTool } as unknown as McpProxyRegistry
    const bindingStore = makeBindingStore()
    const registry = createSessionsRegistry({ persist: false })

    const client = await connectTools(registry, mcpProxy, bindingStore)

    const res = (await client.callTool({
      name: "transmit_message",
      arguments: {
        alias: "agentpush",
        source: "+33600000000",
        contact_ref: "carol",
        text: "hi carol",
        sessionId: "sess_3",
      },
    })) as ToolResult

    expect(res.isError).toBe(true)
    expect(bindingStore.get("agentpush", "+33600000000", "carol")).toBeUndefined()
  })

  it("does not re-point a binding from a revived session back to its dead ancestor", async () => {
    const callTool = vi.fn(
      async (): Promise<ProxyCallOutcome> => mcpTextResult({ status: "sent", message_id: "m" }),
    )
    const mcpProxy = { callTool } as unknown as McpProxyRegistry
    const bindingStore = makeBindingStore()
    const registry = createSessionsRegistry({ persist: false })
    const spawn = (resumedFrom?: string) =>
      registry.spawnAgent({
        workspaceSlug: "default",
        cwd: process.cwd(),
        agentSession: {
          sessionId: `acp_${Math.random()}`,
          async *send() {
            return
          },
          async cancel() {},
          async close() {},
        },
        adapterSlug: "mock-adapter",
        ...(resumedFrom ? { resumedFrom } : {}),
      })
    const original = spawn()
    registry.kill(original.id)
    const revived = spawn(original.id)
    expect(registry.get(revived.id)?.continuedFrom).toBe(original.id)

    bindingStore.upsert({
      alias: "agentpush",
      source: "+33600000000",
      contactRef: "alice",
      sessionId: revived.id,
      mode: "route-or-spawn",
    })
    const client = await connectTools(registry, mcpProxy, bindingStore)
    const send = async (sessionId: string): Promise<ToolResult> =>
      (await client.callTool({
        name: "transmit_message",
        arguments: {
          provider: "agentpush",
          alias: "agentpush",
          source: "+33600000000",
          contact_ref: "alice",
          text: "hi",
          sessionId,
        },
      })) as ToolResult

    // The revived copy still quotes its ancestor's id: binding must stay put.
    expect(JSON.parse(textOf(await send(original.id)))).toMatchObject({ sent: true, bound: true })
    expect(bindingStore.get("agentpush", "+33600000000", "alice")?.sessionId).toBe(revived.id)

    // An unrelated session is still allowed to take the binding over.
    const other = spawn()
    await send(other.id)
    expect(bindingStore.get("agentpush", "+33600000000", "alice")?.sessionId).toBe(other.id)
  })

  it("is not registered when mcpProxy/bindingStore are absent", async () => {
    const registry = createSessionsRegistry({ persist: false })
    const server = new McpServer({ name: "no-transmit-server", version: "0.0.0" })
    registerOrchestrationTools(server, {
      registry,
      sessionEvents: createSessionEventBus(),
      eventRing: createEventRing(),
    })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    const client = new Client({ name: "no-transmit-client", version: "0.0.0" })
    await client.connect(clientTransport)

    const tools = await client.listTools()
    expect(tools.tools.map(t => t.name)).not.toContain("transmit_message")
  })
})
