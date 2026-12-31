/**
 * Cold-wake guard, HTTP prompt route: the only caller that opts in. A prompt
 * POSTed to a cold, full session (either arm) runs on a fresh continuation,
 * and the caller finds it through the old session's `continuedTo`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createMcpServer } from "@agentproto/mcp-server"

import { CONTEXT_CONTINUITY_DEFAULTS } from "../lifecycle/context-continuity.js"
import { createSessionsRegistry, type AgentSessionLike, type AgentStreamEvent, type SessionsRegistry } from "../sessions/sessions.js"
import { startHttpServer, type AgentAdapterResolver } from "../http/http-server.js"
import { createRuntimeEvents } from "../events.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"

const MIN = 60_000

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

interface Harness extends AgentSessionLike {
  prompts: string[]
  steered: unknown[]
}

function harness(used: number, opts?: { gate?: Promise<void>; steering?: boolean }): Harness {
  const h: Harness = {
    sessionId: "acp-cold-http",
    prompts: [],
    steered: [],
    ...(opts?.steering
      ? {
          steeringSupported: true,
          async steer(content: unknown) {
            h.steered.push(content)
            return "steered" as const
          },
        }
      : {}),
    async *send(message): AsyncIterable<AgentStreamEvent> {
      const text = (Array.isArray(message) ? message : [message])
        .map(b => (typeof b === "string" ? b : ((b as { text?: string } | undefined)?.text ?? "")))
        .join("")
      h.prompts.push(text)
      if (opts?.gate) await opts.gate
      yield { kind: "text-delta", text: "ok" }
      yield { kind: "usage_update", size: 100, used }
      yield { kind: "turn-end" }
    },
    async cancel() {},
    async close() {},
  }
  return h
}

describe("cold-wake guard on the HTTP prompt route", () => {
  let tmp: string
  let reg: SessionsRegistry
  let nowMs: number
  let fresh: Harness[]
  let resolveAgentAdapter: AgentAdapterResolver
  let freshOpts: { gate?: Promise<void>; steering?: boolean } | undefined

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "cold-wake-http-"))
    fresh = []
    freshOpts = undefined
    nowMs = Date.now()
    resolveAgentAdapter = async () => ({
      startSession: async () => {
        const f = harness(1, freshOpts)
        fresh.push(f)
        return f
      },
      commandPreview: "fake",
    })
    reg = createSessionsRegistry({ persist: false, transcriptDir: tmp, resolveAgentAdapter, coldWakeNowMs: () => nowMs })
  })
  afterEach(async () => {
    reg.shutdown()
    await reg.settlePendingWrites()
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  async function withServer(run: (base: string) => Promise<void>): Promise<void> {
    const port = await freePort()
    const http = await startHttpServer({
      port,
      auth: { mode: "none" },
      mcpServerFactory: async () => (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
      conversations,
      events: createRuntimeEvents(),
      heartbeat,
      sessions: reg,
      resolveAgentAdapter,
      meta: { workspace: tmp, registered: [] },
    })
    try {
      await run(`http://127.0.0.1:${port}`)
    } finally {
      await http.stop()
    }
  }

  async function coldSession(): Promise<{ id: string; h: Harness }> {
    const h = harness(70)
    const { id } = reg.spawnAgent({
      workspaceSlug: "default",
      cwd: tmp,
      agentSession: h,
      adapterSlug: "fake",
      contextContinuity: {
        ...CONTEXT_CONTINUITY_DEFAULTS,
        mode: "manual",
        autoCompactAtTokens: 0,
        coldWakeGuard: { mode: "auto", atPct: 50, idleMinutes: 60 },
      },
    })
    await reg.sendPrompt(id, "first")
    nowMs += 61 * MIN
    return { id, h }
  }

  const post = (base: string, path: string, prompt: string, extra?: Record<string, unknown>) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt, ...extra }),
    })

  it.each(["", "?wait=false"])("POST /sessions/:id/prompt%s redirects to a continuation", async query => {
    const { id, h } = await coldSession()
    await withServer(async base => {
      const res = await post(base, `/sessions/${id}/prompt${query}`, "wake up")
      expect(res.status).toBeLessThan(300)
      const next = reg.get(id)?.continuedTo
      expect(next).toBeDefined()
      expect(reg.get(id)?.status).toBe("killed")
      // No proof on the call: the continuation gets the prompt in an unknown-origin envelope.
      await vi.waitFor(() => expect(fresh[0]?.prompts).toContainEqual(expect.stringContaining("wake up")), { timeout: 4_000 })
      expect(h.prompts).toEqual(["first"])
    })
  })

  it("the same prompt sent in-daemon with no source stays on the session", async () => {
    const { id, h } = await coldSession()
    await reg.enqueuePrompt(id, "wake up")
    await vi.waitFor(() => expect(h.prompts).toEqual(["first", "wake up"]), { timeout: 5_000 })
    expect(fresh).toHaveLength(0)
    expect(reg.get(id)?.continuedTo).toBeUndefined()
  })

  it("?wait=false with queue: true on a steering harness queues the prompt behind the checkpoint turn, never steers it", async () => {
    let release!: () => void
    freshOpts = { gate: new Promise<void>(r => (release = r)), steering: true }
    const { id } = await coldSession()
    await withServer(async base => {
      // `queue: true` without `force` makes the route ask for `steer: true`.
      const res = await post(base, `/sessions/${id}/prompt?wait=false`, "wake up", { queue: true })
      expect(res.status).toBe(202)
      const next = reg.get(id)!.continuedTo!
      expect(next).toBeDefined()
      // The continuation is held in its checkpoint turn: the prompt waits in its queue.
      expect(reg.get(next)?.promptQueue?.map(p => p.message)).toEqual(["wake up"])
      expect(fresh[0]!.steered).toEqual([])
      release()
      await vi.waitFor(() => expect(fresh[0]!.prompts).toContainEqual(expect.stringContaining("wake up")), { timeout: 4_000 })
      // It ran as its own turn after the checkpoint turn, not inside it.
      expect(fresh[0]!.prompts).toHaveLength(2)
      expect(fresh[0]!.steered).toEqual([])
    })
  })
})
