/**
 * Tests for telegram-bot-creds.ts store + MCP tools.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import {
  makeTelegramBotCredsStore,
  registerTelegramBotTools,
} from "../telegram-bot-creds.js"

function textOf(res: { content?: Array<{ type: string; text?: string }>; isError?: boolean }): string {
  return res.content?.find(c => c.type === "text")?.text ?? ""
}

async function connectTools(telegramCreds: ReturnType<typeof makeTelegramBotCredsStore>): Promise<Client> {
  const server = new McpServer({ name: "telegram-bot-test-server", version: "0.0.0" })
  registerTelegramBotTools(server, { telegramCreds })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "telegram-bot-test-client", version: "0.0.0" })
  await client.connect(clientTransport)
  return client
}

describe("makeTelegramBotCredsStore", () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "telegram-bot-creds-test-"))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it("round-trips a token and reports exists", async () => {
    const store = makeTelegramBotCredsStore(dir)
    await store.write("default", { token: "secret-token" })
    expect(await store.exists("default")).toBe(true)
    const read = await store.read("default")
    expect(read?.token).toBe("secret-token")
  })

  it("returns null and false for missing alias", async () => {
    const store = makeTelegramBotCredsStore(dir)
    expect(await store.exists("missing")).toBe(false)
    expect(await store.read("missing")).toBeNull()
  })
})

describe("telegram_bot_token_set / telegram_bot_token_status", () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "telegram-bot-tools-test-"))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it("stores a token and returns fingerprint without echoing the token", async () => {
    const store = makeTelegramBotCredsStore(dir)
    const client = await connectTools(store)

    const res = (await client.callTool({
      name: "telegram_bot_token_set",
      arguments: { token: "my-secret-bot-token" },
    })) as { content: Array<{ type: string; text?: string }> }

    const parsed = JSON.parse(textOf(res))
    expect(parsed.ok).toBe(true)
    expect(parsed.alias).toBe("default")
    expect(parsed.fingerprint).toBeDefined()
    expect(parsed.token).toBeUndefined()

    const stored = await store.read("default")
    expect(stored?.token).toBe("my-secret-bot-token")
  })

  it("status reports configured false when token missing", async () => {
    const store = makeTelegramBotCredsStore(dir)
    const client = await connectTools(store)

    const res = (await client.callTool({
      name: "telegram_bot_token_status",
      arguments: { alias: "other" },
    })) as { content: Array<{ type: string; text?: string }> }

    const parsed = JSON.parse(textOf(res))
    expect(parsed.configured).toBe(false)
    expect(parsed.token).toBeUndefined()
  })

  it("status reports configured true and identity after token set", async () => {
    const store = makeTelegramBotCredsStore(dir)
    const client = await connectTools(store)

    await client.callTool({
      name: "telegram_bot_token_set",
      arguments: { token: "another-secret", alias: "secondary" },
    })

    const res = (await client.callTool({
      name: "telegram_bot_token_status",
      arguments: { alias: "secondary" },
    })) as { content: Array<{ type: string; text?: string }> }

    const parsed = JSON.parse(textOf(res))
    expect(parsed.configured).toBe(true)
    expect(parsed.fingerprint).toBeDefined()
    expect(parsed.token).toBeUndefined()
  })
})

describe("telegram_bot_set_webhook", () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "telegram-bot-webhook-test-"))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it("returns error when token is not configured", async () => {
    const store = makeTelegramBotCredsStore(dir)
    const client = await connectTools(store)

    const res = (await client.callTool({
      name: "telegram_bot_set_webhook",
      arguments: { url: "https://example.com/inbound/x" },
    })) as { content: Array<{ type: string; text?: string }>; isError?: boolean }

    expect(res.isError).toBe(true)
    const parsed = JSON.parse(textOf(res))
    expect(parsed.error).toBe("telegram_token_not_configured")
  })

  it("calls Telegram setWebhook when token is configured", async () => {
    const store = makeTelegramBotCredsStore(dir)
    await store.write("default", { token: "bot-token" })

    const globalFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, result: true }),
    } as unknown as Response)
    vi.stubGlobal("fetch", globalFetch)

    const client = await connectTools(store)

    try {
      const res = (await client.callTool({
        name: "telegram_bot_set_webhook",
        arguments: { url: "https://example.com/inbound/x", secret_token: "my-secret" },
      })) as { content: Array<{ type: string; text?: string }> }

      const parsed = JSON.parse(textOf(res))
      expect(parsed.ok).toBe(true)
      expect(parsed.url).toBe("https://example.com/inbound/x")
      expect(parsed.secret_token).toBe("my-secret")

      expect(globalFetch).toHaveBeenCalledWith(
        "https://api.telegram.org/botbot-token/setWebhook",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ url: "https://example.com/inbound/x", secret_token: "my-secret" }),
        }),
      )
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe("telegram_bot_token_status verify", () => {
  const TOKEN = "123456:SECRET-verify-token-xyz"
  let dir: string
  let logs: string[]

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "telegram-bot-verify-test-"))
    logs = []
    for (const m of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(" ")) })
    }
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    rmSync(dir, { recursive: true, force: true })
  })

  async function call(args: Record<string, unknown>, timeout?: number, seed = true) {
    const store = makeTelegramBotCredsStore(dir)
    if (seed) await store.write("default", { token: TOKEN })
    const server = new McpServer({ name: "t", version: "0.0.0" })
    registerTelegramBotTools(server, { telegramCreds: store, ...(timeout ? { verifyTimeoutMs: timeout } : {}) })
    const [ct, st] = InMemoryTransport.createLinkedPair()
    await server.connect(st)
    const client = new Client({ name: "c", version: "0.0.0" })
    await client.connect(ct)
    const text = textOf((await client.callTool({ name: "telegram_bot_token_status", arguments: args })) as never)
    expect(text).not.toContain(TOKEN)
    expect(logs.join("\n")).not.toContain(TOKEN)
    return JSON.parse(text)
  }

  it("without verify makes no call and keeps today's shape", async () => {
    const f = vi.fn()
    vi.stubGlobal("fetch", f)
    const r = await call({})
    expect(f).not.toHaveBeenCalled()
    expect(Object.keys(r).sort()).toEqual(["alias", "configured", "fingerprint", "last4"])
  })

  it("accepted token returns verified and the bot identity", async () => {
    const f = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true, result: { id: 42, username: "demo_bot", first_name: "Demo" } }), { status: 200 }),
    )
    vi.stubGlobal("fetch", f)
    const r = await call({ verify: true })
    expect(f.mock.calls[0]![0]).toBe(`https://api.telegram.org/bot${TOKEN}/getMe`)
    expect(r.verified).toBe(true)
    expect(r.bot).toEqual({ id: 42, username: "demo_bot", name: "Demo" })
  })

  it("refused token (401) returns verified false with a reason", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: false, error_code: 401, description: "Unauthorized" }), { status: 401 }),
    ))
    const r = await call({ verify: true })
    expect(r).toMatchObject({ configured: true, verified: false, reason: "token_rejected", http_status: 401, telegram_error: "Unauthorized" })
  })

  it("absent token: configured false, no network call", async () => {
    const f = vi.fn()
    vi.stubGlobal("fetch", f)
    const r = await call({ verify: true }, undefined, false)
    expect(f).not.toHaveBeenCalled()
    expect(r).toMatchObject({ configured: false, verified: false, reason: "telegram_token_not_configured" })
  })

  it("network failure whose message echoes the URL never leaks the token", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError(`fetch failed: https://api.telegram.org/bot${TOKEN}/getMe`)))
    const r = await call({ verify: true })
    expect(r).toMatchObject({ verified: false, reason: "network_error" })
  })

  it("a hanging network gives up after the bounded delay", async () => {
    vi.stubGlobal("fetch", vi.fn((_u: string, init: RequestInit) =>
      new Promise((_res, rej) => init.signal?.addEventListener("abort", () => rej(init.signal?.reason))),
    ))
    const r = await call({ verify: true }, 50)
    expect(r).toMatchObject({ verified: false, reason: "timeout" })
  })

  it("a non-JSON reply maps to telegram_error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("<html>bad gateway</html>", { status: 200 })))
    const r = await call({ verify: true })
    expect(r).toMatchObject({ verified: false, reason: "telegram_error", http_status: 200 })
  })

  it("ok:false with HTTP 200 maps to telegram_error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: false, description: "Something odd" }), { status: 200 }),
    ))
    const r = await call({ verify: true })
    expect(r).toMatchObject({ verified: false, reason: "telegram_error", http_status: 200, telegram_error: "Something odd" })
  })

  it("a 5xx reply maps to telegram_error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: false, description: "Bad Gateway" }), { status: 502 }),
    ))
    const r = await call({ verify: true })
    expect(r).toMatchObject({ verified: false, reason: "telegram_error", http_status: 502 })
  })

  it("an abort while reading the body maps to timeout", async () => {
    const res = new Response("{}", { status: 200 })
    vi.spyOn(res, "json").mockRejectedValue(new DOMException("The operation was aborted", "TimeoutError"))
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(res))
    const r = await call({ verify: true })
    expect(r).toMatchObject({ verified: false, reason: "timeout" })
  })

  it("another body read failure stays telegram_error", async () => {
    const res = new Response("{}", { status: 200 })
    vi.spyOn(res, "json").mockRejectedValue(new TypeError("terminated"))
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(res))
    const r = await call({ verify: true })
    expect(r).toMatchObject({ verified: false, reason: "telegram_error", http_status: 200 })
  })
})
