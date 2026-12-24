/**
 * `GET /approvals/rules` through the real daemon server, with the real sessions registry and held prompts, in a temporary home.
 * Every value is invented.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createMcpServer } from "@agentproto/mcp-server"

import { createSessionsRegistry, type SessionsRegistry } from "../sessions/sessions.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { createRuntimeEvents } from "../events.js"
import { startHttpServer } from "../http/http-server.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { UI_CARD_CHANNEL, WEB_CLICK_CHANNEL } from "../approvals/registry.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"


let home: string
let engine: ApprovalsEngine
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "approvals-rules-read-server-"))
  vi.stubEnv("AGENTPROTO_HOME", home)
})
afterEach(() => {
  vi.unstubAllEnvs()
  engine?.dispose()
  rmSync(home, { recursive: true, force: true })
})

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })

const conversations = (): ConversationStore => ({ async open() {}, async appendTurn() {}, async read() { return { meta: {} as never, turns: [] } }, async list() { return [] }, pathFor: (id: string) => id })
const heartbeat = (): HeartbeatRunner => ({ start() {}, stop() {}, async fireNow() {} })

async function withServer(fn: (base: string, registry: SessionsRegistry) => Promise<void>): Promise<void> {
  const registry = createSessionsRegistry({ persist: false, transcriptDir: join(home, "sessions") })
  engine = createApprovalsEngine({ homeDir: join(home, "approvals"), sessionEvents: createSessionEventBus(), channels: [UI_CARD_CHANNEL, WEB_CLICK_CHANNEL] })
  const port = await freePort()
  const http = await startHttpServer({
    port,
    auth: { mode: "none" },
    token: "test-daemon-token",
    mcpServerFactory: async () => (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
    conversations: conversations(),
    events: createRuntimeEvents(),
    heartbeat: heartbeat(),
    sessions: registry,
    meta: { workspace: process.cwd(), registered: [] },
    approvals: engine,
    approvalsWebOrigins: [],
  })
  try {
    await fn(`http://127.0.0.1:${port}`, registry)
  } finally {
    await http.stop()
    registry.shutdown()
  }
}

describe("the rules routes through the daemon server", () => {
  it("answers a call with no operator proof 403 on both routes, with or without an app call token or a foreign Origin", async () => {
    await withServer(async base => {
      for (const [url, headers] of [
        ["/approvals/rules", {}],
        ["/approvals/rules/preview?agent=drafter&target=app%3Acrm%2Fsend_mail", {}],
        ["/approvals/rules", { "x-agentproto-app-call": "anything" }],
        ["/approvals/rules", { origin: "https://elsewhere.example" }],
      ] as const) {
        const res = await fetch(`${base}${url}`, { headers })
        expect(res.status).toBe(403)
        expect(JSON.stringify(await res.json())).not.toContain("app:crm/send_mail")
      }
    })
  })

  it("does not take `rules` for an approval id: the id route is not served for it", async () => {
    await withServer(async base => {
      const res = await fetch(`${base}/approvals/rules`)
      expect(((await res.json()) as { error?: string }).error).not.toBe("approval_not_found")
    })
  })
})
