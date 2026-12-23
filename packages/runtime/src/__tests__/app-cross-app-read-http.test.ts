/**
 * A screen of one app reading a tool another app exposes, over the real
 * `POST /apps/:appId/tool-call` route: the call targets the OTHER app's id, so
 * the exposure rules of that app apply (`access: read` answers, `write` is
 * refused for a caller without a session). Two made-up apps, a fake imported
 * tool, no network.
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

describe("a screen reads a tool exposed by another app", () => {
  let dir: string
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true })
  })

  async function run(fn: (call: (appId: string, tool: string) => Promise<Response>, imported: ReturnType<typeof vi.fn>) => Promise<void>) {
    dir = await mkdtemp(join(tmpdir(), "agentproto-cross-app-read-"))
    await writeFile(join(dir, "ui.html"), "<!doctype html><html><body>board</body></html>")
    const appRegistry = createAppRegistry()
    appRegistry.upsertApp({
      appId: READER,
      dir,
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: { path: join(dir, "ui.html"), tools: [] },
    })
    appRegistry.upsertApp({
      appId: OWNER,
      dir,
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      exposes: {
        prefix: "ledger",
        agents: [],
        workflows: [],
        tools: [
          { id: "imported:fake/list_entries", mcpName: "list_entries", access: "read", description: "Lists entries." },
          { id: "imported:fake/add_entry", mcpName: "add_entry", access: "write", description: "Adds an entry." },
        ],
      },
    })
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
      appToolCallDeps: { exposedToolsMode: "read", callImportedTool: imported },
    }
    const http = await startHttpServer(opts)
    try {
      await fn(
        (appId, tool) =>
          fetch(`http://127.0.0.1:${port}/apps/${encodeURIComponent(appId)}/tool-call`, {
            method: "POST",
            headers: { authorization: `Bearer ${BEARER}`, "content-type": "application/json" },
            body: JSON.stringify({ tool, args: {} }),
          }),
        imported,
      )
    } finally {
      await http.stop()
      registry.shutdown()
    }
  }

  it("reads an access: read tool of the other app", async () => {
    await run(async (call, imported) => {
      const res = await call(OWNER, "imported:fake/list_entries")
      expect(res.status).toBe(200)
      const body = (await res.json()) as { content: { text: string }[]; isError?: boolean }
      expect(body.content[0]!.text).not.toMatch(/^app_tool_call:/)
      expect(body.isError, body.content[0]!.text).not.toBe(true)
      // The route keeps its JSON-in-text envelope around the imported result.
      const inner = JSON.parse(body.content[0]!.text) as { content: { text: string }[] }
      expect(JSON.parse(inner.content[0]!.text)).toEqual({ tool: "list_entries", entries: ["a", "b"] })
      expect(imported).toHaveBeenCalledTimes(1)
    })
  })

  it("still refuses an access: write tool of the other app", async () => {
    await run(async (call, imported) => {
      const res = await call(OWNER, "imported:fake/add_entry")
      const body = (await res.json()) as { content: { text: string }[]; isError?: boolean }
      expect(body.isError).toBe(true)
      expect(body.content[0]!.text).toMatch(/access: write, which needs a caller session/)
      expect(imported).not.toHaveBeenCalled()
    })
  })
})
