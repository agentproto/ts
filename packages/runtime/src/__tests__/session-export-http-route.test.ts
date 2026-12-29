import { mkdir, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { dirname } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createMcpServer } from "@agentproto/mcp-server"

import type { HeartbeatRunner } from "../automation/heartbeat.js"
import type { ConversationStore } from "../conversations/conversations.js"
import { createRuntimeEvents } from "../events.js"
import { startHttpServer } from "../http/http-server.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import { sessionEventsPath } from "../transcripts/transcript-writer.js"

const conversations: ConversationStore = {
  async open() {},
  async appendTurn() {},
  async read() { return { meta: {} as never, turns: [] } },
  async list() { return [] },
  pathFor: id => id,
}
const heartbeat: HeartbeatRunner = { start() {}, stop() {}, async fireNow() {} }

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port
      server.close(() => resolve(port))
    })
  })
}

describe("GET /sessions/:id/export", () => {
  let http: Awaited<ReturnType<typeof startHttpServer>> | undefined
  let base: string
  let sessionId: string
  const get = (query: string, accept = "*/*") =>
    fetch(`${base}/sessions/${sessionId}/export?${query}`, { headers: { accept } })

  beforeEach(async () => {
    const port = await freePort()
    base = `http://127.0.0.1:${port}`
    const sessions = createSessionsRegistry({ persist: false })
    sessionId = sessions.registerBrowser({
      adapterId: "chrome-live",
      port: 9222,
      baseUrl: "http://127.0.0.1:9222",
      wasAlreadyRunning: true,
      stop: async () => {},
    }).id
    const eventsPath = sessionEventsPath(sessionId)
    await mkdir(dirname(eventsPath), { recursive: true })
    await writeFile(eventsPath, JSON.stringify({
      kind: "user-prompt", text: "Export this transcript.", seq: 1, ts: "2025-01-01T00:00:00Z",
    }) + "\n")

    http = await startHttpServer({
      port,
      auth: { mode: "none" },
      mcpServerFactory: async () => (await createMcpServer({ specs: [], name: "test", version: "0" })).server,
      conversations,
      events: createRuntimeEvents(),
      heartbeat,
      sessions,
      meta: { workspace: process.cwd(), registered: [] },
    })
  })

  afterEach(async () => {
    await http?.stop()
  })

  it("rejects unknown formats with invalid_format", async () => {
    const response = await get("source=daemon&format=xml")
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: "invalid_format" })
  })

  it("returns raw markdown only when requested by query", async () => {
    const response = await get("source=daemon", "text/markdown")
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toContain("application/json")
    const envelope = await response.json() as { content: string }
    expect(envelope).toMatchObject({
      sessionId, format: "markdown", content: expect.stringContaining("Export this transcript."),
    })
    for (const query of ["source=daemon&raw=1", "source=daemon&raw=1&format=json"]) {
      const raw = await get(query, "application/json")
      expect(raw.status).toBe(200)
      expect(raw.headers.get("content-type")).toMatch(/^text\/markdown\b/)
      expect(await raw.text()).toBe(envelope.content)
    }
    const json = await get("source=daemon&format=json")
    expect(await json.json()).toMatchObject({ sessionId, format: "json" })
  })

  it("keeps 404 and 422 as JSON errors even in raw mode", async () => {
    const failed = await get("source=native&harness=unknown-exporter&raw=1")
    expect(failed.status).toBe(422)
    expect(await failed.json()).toMatchObject({ error: "export_failed", sessionId })

    const missing = await fetch(`${base}/sessions/sess_unknown/export?source=native&raw=1`)
    expect(missing.status).toBe(404)
    expect(await missing.json()).toMatchObject({ error: "export_failed", sessionId: "sess_unknown" })
  })
})
