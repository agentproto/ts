/**
 * What a screen served at `GET /apps/:appId/ui` can and cannot reach in another
 * app, behaving like a page: same origin, no daemon bearer. Two made-up apps and
 * a fake imported tool, no network.
 *
 * - `window.McpApp.callTool` (the injected bridge) only ever posts to its own
 *   app's route; it has no app parameter, and an `app_tool_call` meta-call
 *   naming another app is refused.
 * - A page script that does its own same-origin `fetch` to the other app's
 *   `/apps/:id/tool-call` route reaches that app's `exposes.tools`: an
 *   `access: read` tool answers, a `write` tool is refused.
 * - Over the tunnel (forwarded request) the same call needs the daemon bearer,
 *   and a link-session token of one app opens nothing in the other.
 * - On the `/mcp` gateway (what an MCP host forwards a panel's `tools/call` to)
 *   the exposed read tool is callable by its MCP name.
 */

import { afterEach, describe, expect, it, vi } from "vitest"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createMcpServer } from "@agentproto/mcp-server"
import { startHttpServer, type RuntimeHttpServerOptions } from "../http/http-server.js"
import { createRuntimeEvents } from "../events.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import { createAppRegistry } from "../apps/registry.js"
import { registerExposedAppTools } from "../apps/exposed-tools.js"
import { mintAppLinkSessionToken, resetAppLinkSigningKeyCacheForTests } from "../apps/link-token.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })
}

const conversations: ConversationStore = {
  async open() {},
  async appendTurn() {},
  async read() {
    return { meta: {} as never, turns: [] }
  },
  async list() {
    return []
  },
  pathFor: (id: string) => id,
}
const heartbeat: HeartbeatRunner = { start() {}, stop() {}, async fireNow() {} }

const READER = "@acme/reader-board"
const OWNER = "@acme/ledger-box"
const BEARER = "test-bearer"
const FORWARDED = { "x-forwarded-for": "203.0.113.7" }

const exposes = {
  prefix: "ledger",
  agents: [],
  workflows: [],
  tools: [
    { id: "imported:fake/list_entries", mcpName: "list_entries", access: "read" as const, description: "Lists entries." },
    { id: "imported:fake/add_entry", mcpName: "add_entry", access: "write" as const, description: "Adds an entry." },
  ],
}

describe("a screen and another app's exposed tool", () => {
  let dir: string
  afterEach(async () => {
    resetAppLinkSigningKeyCacheForTests()
    if (dir) await rm(dir, { recursive: true, force: true })
  })

  type Page = {
    origin: string
    /** What a page's own `fetch` sends: same origin, no bearer. */
    post: (appId: string, tool: string, args?: Record<string, unknown>, headers?: Record<string, string>) => Promise<Response>
    html: (appId: string) => Promise<string>
    mintLink: (appId: string) => string
    imported: ReturnType<typeof vi.fn>
  }

  async function run(fn: (page: Page) => Promise<void>) {
    dir = await mkdtemp(join(tmpdir(), "agentproto-cross-app-read-"))
    await writeFile(join(dir, "ui.html"), "<!doctype html><html><head></head><body>board</body></html>")
    const keyPath = join(dir, "app_link_hmac")
    const appRegistry = createAppRegistry()
    appRegistry.upsertApp({ appId: READER, dir, agents: [], workflows: [], unvalidatedAgentTools: [], ui: { path: join(dir, "ui.html"), tools: [] } })
    appRegistry.upsertApp({ appId: OWNER, dir, agents: [], workflows: [], unvalidatedAgentTools: [], exposes })
    const imported = vi.fn(async (_alias: string, tool: string) => ({
      content: [{ type: "text", text: JSON.stringify({ tool, entries: ["a", "b"] }) }],
    }))
    const registry = createSessionsRegistry({ persist: false, spawnPty: () => ({ pid: 1, write() {}, resize() {}, kill() {}, onData() {}, onExit() {} }) })
    const port = await freePort()
    const opts: RuntimeHttpServerOptions = {
      port,
      auth: { mode: "bearer", token: BEARER },
      mcpServerFactory: async () => (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
      conversations,
      events: createRuntimeEvents(),
      heartbeat,
      meta: { workspace: process.cwd(), registered: [] },
      sessions: registry,
      resolveAgentAdapter: (async () => {
        throw new Error("not used in this test")
      }) as never,
      appRegistry,
      appLinkKeyPath: keyPath,
      appToolCallDeps: { exposedToolsMode: "read", callImportedTool: imported, dispatchTool: async (tool, args) => ({ tool, args }) },
    }
    const http = await startHttpServer(opts)
    const origin = `http://127.0.0.1:${port}`
    const pageHeaders = { origin, referer: `${origin}/apps/${encodeURIComponent(READER)}/ui`, "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors" }
    try {
      await fn({
        origin,
        post: (appId, tool, args = {}, headers = {}) =>
          fetch(`${origin}/apps/${encodeURIComponent(appId)}/tool-call`, {
            method: "POST",
            headers: { ...pageHeaders, "content-type": "application/json", ...headers },
            body: JSON.stringify({ tool, args }),
          }),
        html: async appId => (await fetch(`${origin}/apps/${encodeURIComponent(appId)}/ui`, { headers: { accept: "text/html" } })).text(),
        mintLink: appId => mintAppLinkSessionToken({ appId, claims: { sessionId: "s1", telegramUserId: "42" }, ttlMs: 60_000, keyPath }).token,
        imported,
      })
    } finally {
      await http.stop()
      registry.shutdown()
    }
  }

  const textOf = async (res: Response) => ((await res.json()) as { content?: { text: string }[]; error?: string; message?: string })

  it("the injected bridge posts only to its own app's route", async () => {
    await run(async page => {
      const html = await page.html(READER)
      const target = /var toolTarget = ("[^"]*");/.exec(html)?.[1]
      expect(target).toBeDefined()
      expect(JSON.parse(target!)).toMatch(/tool-call$/)
      expect(target).not.toContain("ledger")
      // The bridge's callTool is `fetch(toolTarget, { body: { tool, args, requestId } })`: no app argument,
      // and the request id is a sibling of `args`, never inside it.
      expect(html).toMatch(/JSON\.stringify\(\{ tool: name, args: args \|\| \{\}, requestId: newRequestId\(\) \}\)/)
    })
  })

  it("what the bridge sends to its own route cannot read the other app's tool", async () => {
    await run(async page => {
      const res = await page.post(READER, "imported:fake/list_entries")
      expect(JSON.stringify(await res.json())).toContain("ui.tools allowlist")
      expect(page.imported).not.toHaveBeenCalled()
      expect(page.imported).not.toHaveBeenCalled()
    })
  })

  it("an app_tool_call meta-call naming the other app is refused with 400", async () => {
    await run(async page => {
      const res = await page.post(READER, "app_tool_call", { appId: OWNER, tool: "imported:fake/list_entries" })
      expect(res.status).toBe(400)
      expect(page.imported).not.toHaveBeenCalled()
    })
  })

  it("a same-origin page fetch to the other app's route, with no bearer, reads an access: read tool", async () => {
    await run(async page => {
      const res = await page.post(OWNER, "imported:fake/list_entries")
      expect(res.status).toBe(200)
      const body = await textOf(res)
      expect(body.content![0]!.text).not.toMatch(/^app_tool_call:/)
      // The route keeps its JSON-in-text envelope around the imported result.
      const inner = JSON.parse(body.content![0]!.text) as { content: { text: string }[] }
      expect(JSON.parse(inner.content[0]!.text)).toEqual({ tool: "list_entries", entries: ["a", "b"] })
      expect(page.imported).toHaveBeenCalledTimes(1)
    })
  })

  it("the same call for an access: write tool is refused", async () => {
    await run(async page => {
      const res = await page.post(OWNER, "imported:fake/add_entry")
      const body = await textOf(res)
      expect(body.content![0]!.text).toMatch(/access: write, which needs a caller session/)
      expect(page.imported).not.toHaveBeenCalled()
    })
  })

  it("over the tunnel (forwarded request) the same read needs the daemon bearer", async () => {
    await run(async page => {
      const res = await page.post(OWNER, "imported:fake/list_entries", {}, FORWARDED)
      expect(res.status).toBe(401)
      expect(page.imported).not.toHaveBeenCalled()
      const withBearer = await page.post(OWNER, "imported:fake/list_entries", {}, { ...FORWARDED, authorization: `Bearer ${BEARER}` })
      expect(withBearer.status).toBe(200)
    })
  })

  it("a link-session token of one app opens nothing in the other, and does not reach exposes.tools in its own", async () => {
    await run(async page => {
      const token = page.mintLink(READER)
      const other = await page.post(OWNER, "imported:fake/list_entries", {}, { ...FORWARDED, authorization: `Bearer ${token}` })
      expect(other.status).toBe(401)
      const own = await page.post(READER, "imported:fake/list_entries", {}, { ...FORWARDED, authorization: `Bearer ${token}` })
      expect(JSON.stringify(await own.json())).toContain("ui.toolScope — refused under a scoped link token")
      expect(page.imported).not.toHaveBeenCalled()
    })
  })

  it("on the /mcp gateway an exposed read tool is callable by its MCP name, a write tool is not offered", async () => {
    dir = await mkdtemp(join(tmpdir(), "agentproto-cross-app-read-"))
    const appRegistry = createAppRegistry()
    appRegistry.upsertApp({ appId: OWNER, dir, agents: [], workflows: [], unvalidatedAgentTools: [], exposes })
    const imported = vi.fn(async (_alias: string, tool: string) => ({ content: [{ type: "text", text: tool }] }))
    const server = new McpServer({ name: "gateway", version: "0" })
    await registerExposedAppTools(server, { appRegistry, mode: "read", callImportedTool: imported })
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await server.connect(serverSide)
    const client = new Client({ name: "t", version: "0" }, { capabilities: {} })
    await client.connect(clientSide)
    expect((await client.listTools()).tools.map(t => t.name)).toEqual(["ledger_list_entries"])
    expect(await client.callTool({ name: "ledger_list_entries", arguments: {} })).toEqual({ content: [{ type: "text", text: "list_entries" }] })
    await expect(client.callTool({ name: "ledger_add_entry", arguments: {} })).resolves.toMatchObject({ isError: true })
    expect(imported).toHaveBeenCalledTimes(1)
  })
})
