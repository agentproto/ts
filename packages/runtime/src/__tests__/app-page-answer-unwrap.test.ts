/**
 * A page served by the daemon reaches its app tools through the injected
 * `window.McpApp` bridge, and the route answers a daemon tool's own MCP result
 * wrapped a second time. The page's client (`@agentproto/app-client`) must hand
 * the page the tool's data, whatever that nesting. Real server (`startHttpServer`),
 * the bridge script as the daemon injects it into the served page, and the real
 * client on top of it.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer } from "node:net"
import vm from "node:vm"
import { createMcpServer } from "@agentproto/mcp-server"
import { connectMcpApp, McpToolError } from "@agentproto/app-client"

import { startHttpServer } from "../http/http-server.js"
import { createRuntimeEvents } from "../events.js"
import { createAppRegistry, type AppRegistry } from "../apps/registry.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"

const APP_ID = "demo-app"

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address()
      const port = typeof addr === "object" && addr ? addr.port : 0
      srv.close(() => resolve(port))
    })
  })
}

const noopConversations = (): ConversationStore => ({ list: () => [], get: () => undefined } as unknown as ConversationStore)
const noopHeartbeat = (): HeartbeatRunner => ({ status: () => ({}) } as unknown as HeartbeatRunner)

/** What a daemon tool answers: an MCP result whose text is JSON. */
const mcpResult = (value: unknown, isError = false) => ({ content: [{ type: "text", text: JSON.stringify(value) }], ...(isError ? { isError: true } : {}) })

describe("an app page served by the daemon gets its tools' data, not a wrapped answer", () => {
  let dir: string
  let appRegistry: AppRegistry
  const globals = globalThis as { window?: unknown }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "app-page-unwrap-"))
    await writeFile(join(dir, "ui.html"), "<!doctype html><html><head></head><body>page</body></html>", "utf8")
    appRegistry = createAppRegistry()
    appRegistry.upsertApp({
      appId: APP_ID,
      dir,
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: { path: join(dir, "ui.html"), tools: ["demo_run", "demo_fail"] },
      installedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    } as never)
  })

  afterEach(async () => {
    delete globals.window
    await rm(dir, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  async function onServedPage<T>(fn: (call: (tool: string, args?: Record<string, unknown>) => Promise<unknown>) => Promise<T>): Promise<T> {
    const port = await freePort()
    const http = await startHttpServer({
      port,
      auth: { mode: "none" },
      mcpServerFactory: async () => (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
      conversations: noopConversations(),
      events: createRuntimeEvents(),
      heartbeat: noopHeartbeat(),
      meta: { workspace: process.cwd(), registered: [] },
      appRegistry,
      appToolCallDeps: {
        dispatchTool: async (name: string) => (name === "demo_fail" ? mcpResult({ error: "nope" }, true) : mcpResult({ appRunId: "run_1", sessions: [{ sessionId: "sess_1" }] })),
      },
    })
    try {
      const pageUrl = new URL(`http://127.0.0.1:${port}/apps/${APP_ID}/ui/`)
      const html = await (await fetch(pageUrl)).text()
      // The bridge as the daemon injected it into this page, run with the page's own address.
      const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]!).find(s => s.includes("__AGENTPROTO_UI_TRANSPORT__"))
      expect(script).toBeDefined()
      const window: Record<string, unknown> = { crypto: globalThis.crypto }
      const context = vm.createContext({
        window,
        location: { href: pageUrl.href, hostname: pageUrl.hostname, protocol: pageUrl.protocol, hash: "", search: "", pathname: pageUrl.pathname, origin: pageUrl.origin },
        history: { state: null, replaceState() {} },
        fetch: (url: string | URL, init?: RequestInit) => fetch(new URL(String(url), pageUrl), init),
        URL,
        URLSearchParams,
        Uint8Array,
        Promise,
        console,
      })
      vm.runInContext(script!, context)
      globals.window = window
      const bridge = await (window.McpApp as { connect(): Promise<{ callTool(n: string, a?: Record<string, unknown>): Promise<unknown> }> }).connect()
      return await fn((tool, args) => bridge.callTool(tool, args))
    } finally {
      await http.stop()
    }
  }

  it("the route really answers an app tool wrapped twice", async () => {
    await onServedPage(async call => {
      const raw = (await call("demo_run")) as { content: { text: string }[] }
      const inner = JSON.parse(raw.content[0]!.text) as { content: { text: string }[] }
      expect(JSON.parse(inner.content[0]!.text)).toMatchObject({ appRunId: "run_1" })
    })
  })

  it("the page's client opens every layer: callTool returns the data", async () => {
    await onServedPage(async call => {
      const connection = await connectMcpApp()
      expect(connection.mode).toBe("host")
      void call
      expect(await connection.callTool("demo_run")).toEqual({ appRunId: "run_1", sessions: [{ sessionId: "sess_1" }] })
    })
  })

  it("a failure wrapped inside the second layer still rejects", async () => {
    await onServedPage(async () => {
      const connection = await connectMcpApp()
      await expect(connection.callTool("demo_fail")).rejects.toBeInstanceOf(McpToolError)
    })
  })
})
