/**
 * HTTP surface of `POST /sessions/:id/opened-prs`: the route the Claude Code
 * `hook pr-stamp` lane uses to record a PR an external session (`cc:<id>`)
 * opened, so the sentinel auto-link (`onOpenedPr`) arms exactly as for a
 * daemon-spawned session.
 */
import { describe, it, expect, vi } from "vitest"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createMcpServer } from "@agentproto/mcp-server"

import { createSessionsRegistry } from "../sessions/sessions.js"
import { startHttpServer, type AgentAdapterResolver } from "../http/http-server.js"
import { createRuntimeEvents } from "../events.js"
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
const resolveAgentAdapter: AgentAdapterResolver = async () => ({ startSession: vi.fn(), commandPreview: "x" })

const PR_URL = "https://github.com/agentproto/ts/pull/2447"
const post = (base: string, path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  })

describe("POST /sessions/:id/opened-prs", () => {
  it("records the PR on an external row and fires onOpenedPr once per url", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "opened-prs-"))
    const onOpenedPr = vi.fn()
    const registry = createSessionsRegistry({ persist: false, transcriptDir: tmp, onOpenedPr })
    const port = await freePort()
    const http = await startHttpServer({
      port,
      auth: { mode: "none" },
      mcpServerFactory: async () => (await createMcpServer({ specs: [], name: "t", version: "0" })).server,
      conversations,
      events: createRuntimeEvents(),
      heartbeat,
      sessions: registry,
      resolveAgentAdapter,
      meta: { workspace: process.cwd(), registered: [] },
    })
    const base = `http://127.0.0.1:${port}`
    try {
      registry.touchExternal({ id: "cc:chat-1", host: "claude-desktop" })
      const res = await post(base, "/sessions/cc%3Achat-1/opened-prs", { url: PR_URL })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { ok: boolean; session: { openedPrs?: Array<{ number: number; url: string }> } }
      expect(body.ok).toBe(true)
      expect(body.session.openedPrs).toMatchObject([{ number: 2447, url: PR_URL }])
      expect(registry.get("cc:chat-1")?.openedPrs).toMatchObject([{ number: 2447, url: PR_URL }])

      // The sentinel auto-link hook fired for the newly-recorded PR.
      expect(onOpenedPr).toHaveBeenCalledTimes(1)
      expect(onOpenedPr).toHaveBeenCalledWith("cc:chat-1", { adapter: "claude-code", number: 2447, url: PR_URL }, expect.anything())

      // Idempotent: a repeated url records nothing new and fires no second hook.
      expect((await post(base, "/sessions/cc%3Achat-1/opened-prs", { url: PR_URL })).status).toBe(200)
      expect(onOpenedPr).toHaveBeenCalledTimes(1)
      expect(registry.get("cc:chat-1")?.openedPrs).toHaveLength(1)
    } finally {
      await http.stop()
      registry.shutdown()
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("rejects a bad url, an unknown session, a non-external row and an untrusted claim", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "opened-prs-"))
    const registry = createSessionsRegistry({ persist: false, transcriptDir: tmp })
    const port = await freePort()
    const http = await startHttpServer({
      port,
      auth: { mode: "none" },
      mcpServerFactory: async () => (await createMcpServer({ specs: [], name: "t", version: "0" })).server,
      conversations,
      events: createRuntimeEvents(),
      heartbeat,
      sessions: registry,
      resolveAgentAdapter,
      meta: { workspace: process.cwd(), registered: [] },
    })
    const base = `http://127.0.0.1:${port}`
    try {
      registry.touchExternal({ id: "cc:chat-1", host: "claude-desktop" })
      const spawned = registry.spawnAgent({
        workspaceSlug: "w",
        cwd: "/tmp",
        agentSession: {
          sessionId: "acp-x",
          pid: 1,
          async *send() {
            yield { kind: "turn-end", reason: "completed" }
          },
          async cancel() {},
          async close() {},
        },
        adapterSlug: "mock",
      })

      expect((await post(base, "/sessions/cc%3Achat-1/opened-prs", { url: "https://example.com/pr/1" })).status).toBe(400)
      expect((await post(base, "/sessions/cc%3Achat-1/opened-prs", {})).status).toBe(400)
      expect((await post(base, "/sessions/cc%3Anope/opened-prs", { url: PR_URL })).status).toBe(404)
      expect((await post(base, `/sessions/${spawned.id}/opened-prs`, { url: PR_URL })).status).toBe(409)
      // A request that crossed a proxy is not a trusted claim.
      expect(
        (await post(base, "/sessions/cc%3Achat-1/opened-prs", { url: PR_URL }, { "x-forwarded-for": "203.0.113.7" }))
          .status,
      ).toBe(403)

      expect(registry.get("cc:chat-1")?.openedPrs).toBeUndefined()
    } finally {
      await http.stop()
      registry.shutdown()
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
