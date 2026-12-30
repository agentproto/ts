/**
 * `GET /approvals/inbox` through the real daemon server, with the real sessions registry and held prompts, in a temporary home.
 * Every value is invented.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createMcpServer } from "@agentproto/mcp-server"

import { createSessionsRegistry, type AgentSessionLike, type SessionsRegistry } from "../sessions/sessions.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { createRuntimeEvents } from "../events.js"
import { startHttpServer } from "../http/http-server.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { UI_CARD_CHANNEL, WEB_CLICK_CHANNEL } from "../approvals/registry.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"
import { openAnswering } from "./helpers/open-answering.js"
import { driverAsks, idOf, noteParked } from "./helpers/driver-request-ids.js"

const SECRET = "sk-live-0123456789abcdef"
const OPTIONS = [{ optionId: "opt-once", name: "Allow once", kind: "allow_once" }, { optionId: "opt-reject", name: "Reject", kind: "reject_once" }]

let home: string
let engine: ApprovalsEngine
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "approvals-inbox-server-"))
  vi.stubEnv("AGENTPROTO_HOME", home)
  openAnswering()
})
afterEach(() => {
  vi.unstubAllEnvs()
  engine?.dispose()
  rmSync(home, { recursive: true, force: true })
})

function holdSession(requestId: string, extra: Record<string, unknown>): AgentSessionLike {
  let release: (() => void) | null = null
  const session: AgentSessionLike = {
    sessionId: `acp-${requestId}`,
    pid: 987_654_242,
    async *send() {
      yield { kind: "agent-prompt", toolCallId: requestId, toolName: "Bash", text: `Allow "Bash" with ${SECRET}?`, options: OPTIONS, ...extra }
      await new Promise<void>(r => { release = r })
      yield { kind: "turn-end", reason: "completed" }
    },
    respondPermission() {
      release?.()
      return true
    },
    async cancel() {},
    async close() {
      release?.()
    },
  }
  driverAsks(session, requestId)
  return session
}

async function park(registry: SessionsRegistry, session: AgentSessionLike): Promise<string> {
  const desc = registry.spawnAgent({ workspaceSlug: "default", cwd: "/tmp", agentSession: session, adapterSlug: "claude-code", permissionHold: true })
  void registry.sendPrompt(desc.id, "go").catch(() => {})
  for (let i = 0; i < 100 && registry.listPendingPermissions({ sessionId: desc.id }).length === 0; i++) await new Promise(r => setTimeout(r, 5))
  noteParked(registry, desc.id, session)
  return desc.id
}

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

describe("GET /approvals/inbox through the daemon server", () => {
  it("lists a request, a held prompt and a held question from the real registry, masked, each with its answer route", async () => {
    await withServer(async (base, registry) => {
      const request = engine.request({ kind: "send", title: "Send the invoice", preview: {}, payload: { n: 1 } }, { operator: true })
      const toolSession = await park(registry, holdSession("perm-tool", { rawInput: { command: `curl ${SECRET}`, apiKey: "plain-value" } }))
      const questionSession = await park(registry, holdSession("perm-question", { request: "question", question: { prompt: `Use ${SECRET}?`, choices: [{ optionId: "a", label: "Yes" }], allowFreeText: false, apiKey: "plain-value" } }))
      const res = await fetch(`${base}/approvals/inbox`)
      expect(res.status).toBe(200)
      const body = (await res.json()) as { items: any[]; history: string }
      expect(body.history).toBe("approvals-only")
      expect(body.items.map(i => i.source).sort()).toEqual(["approval", "harness-permission", "question"])
      const tool = body.items.find(i => i.source === "harness-permission")
      expect(tool).toMatchObject({ id: idOf("perm-tool"), sessionId: toolSession, answer: { method: "POST", path: `/permissions/${idOf("perm-tool")}` } })
      expect(body.items.find(i => i.source === "question")).toMatchObject({ id: idOf("perm-question"), sessionId: questionSession })
      expect(body.items.find(i => i.source === "approval")).toMatchObject({ id: request.id, answer: { path: `/approvals/${request.id}/decision` } })
      const text = JSON.stringify(body)
      expect(text).not.toContain(SECRET)
      expect(text).not.toContain("plain-value")
      // The route that answers a held prompt is the one the list names, and the list reads it as gone afterwards.
      const answered = await fetch(`${base}${tool.answer.path}`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer test-daemon-token" }, body: JSON.stringify({ decision: "deny" }) })
      expect(answered.status).toBe(200)
      const after = (await (await fetch(`${base}/approvals/inbox`)).json()) as { items: any[] }
      expect(after.items.map(i => i.id)).not.toContain(idOf("perm-tool"))
    })
  })

  it("refuses a call carrying an app call token, and reads like GET /approvals otherwise", async () => {
    await withServer(async base => {
      const refused = await fetch(`${base}/approvals/inbox`, { headers: { "x-agentproto-app-call": "anything" } })
      expect(refused.status).toBe(403)
      const foreign = await fetch(`${base}/approvals/inbox`, { headers: { origin: "https://elsewhere.example" } })
      const plain = await fetch(`${base}/approvals`, { headers: { origin: "https://elsewhere.example" } })
      expect(foreign.status).toBe(plain.status)
    })
  })
})
