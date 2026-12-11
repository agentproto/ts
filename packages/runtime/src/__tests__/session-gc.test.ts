/**
 * `SessionsRegistry.gcSessions` — bulk garbage-collect of terminal sessions
 * (archive by default, `forget` to drop the descriptor). Mirrors
 * session-archive-mcp.test.ts's registry harness.
 */

import { describe, it, expect, afterEach } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { createMcpServer } from "@agentproto/mcp-server"

import { registerSessionTools } from "../session-tools.js"
import { createSessionsRegistry } from "../sessions.js"
import { createSessionEventBus } from "../session-event-bus.js"
import type { AgentSessionLike, AgentStreamEvent } from "../sessions.js"

let n = 0
function fakeAgentSession(): AgentSessionLike {
  return {
    sessionId: `c_${n++}`,
    // eslint-disable-next-line require-yield
    async *send(): AsyncIterable<AgentStreamEvent> {
      return
    },
    async cancel() {},
    async close() {},
  }
}

function reg() {
  return createSessionsRegistry({ sessionEvents: createSessionEventBus(), persist: false })
}

function spawnLive(registry: ReturnType<typeof reg>): string {
  return registry.spawnAgent({
    workspaceSlug: "default",
    cwd: process.cwd(),
    agentSession: fakeAgentSession(),
    adapterSlug: "claude-code",
  }).id
}

function spawnDead(registry: ReturnType<typeof reg>): string {
  const id = spawnLive(registry)
  registry.kill(id)
  return id
}

describe("gcSessions", () => {
  it("archives terminal sessions by default and never touches a live one", () => {
    const registry = reg()
    const dead = spawnDead(registry)
    const live = spawnLive(registry)

    const res = registry.gcSessions({})
    expect(res.mode).toBe("archived")
    expect(res.ids).toContain(dead)
    expect(res.ids).not.toContain(live)
    expect(registry.get(dead)?.archived).toBe(true)
    expect(registry.get(live)?.archived).not.toBe(true)
    registry.shutdown()
  })

  it("forget drops the descriptor entirely", () => {
    const registry = reg()
    const dead = spawnDead(registry)

    const res = registry.gcSessions({ forget: true })
    expect(res.mode).toBe("forgotten")
    expect(res.ids).toContain(dead)
    expect(registry.get(dead)).toBeUndefined()
    registry.shutdown()
  })

  it("olderThanDays keeps sessions more recent than the cutoff", () => {
    const registry = reg()
    const oldId = spawnDead(registry)
    const recentId = spawnDead(registry)
    const old = registry.get(oldId)
    if (old) old.endedAt = new Date(Date.now() - 10 * 86_400_000).toISOString()

    const res = registry.gcSessions({ olderThanDays: 7 })
    expect(res.ids).toContain(oldId)
    expect(res.ids).not.toContain(recentId)
    registry.shutdown()
  })

  it("onlyIds scopes GC to an allowlist", () => {
    const registry = reg()
    const a = spawnDead(registry)
    const b = spawnDead(registry)

    const res = registry.gcSessions({ onlyIds: new Set([a]) })
    expect(res.ids).toEqual([a])
    expect(registry.get(b)?.archived).not.toBe(true)
    registry.shutdown()
  })
})

describe("gcSessions skips rows already archived", () => {
  it("a second archive pass neither re-archives nor re-retires an archived row", () => {
    const registry = reg()
    const dead = spawnDead(registry)
    const retired: string[] = []
    registry.onSessionRetired(ev => retired.push(ev.sessionId))

    expect(registry.gcSessions({}).ids).toEqual([dead])
    expect(retired).toEqual([dead])

    const again = registry.gcSessions({})
    expect(again.ids).toEqual([])
    expect(retired).toEqual([dead])
    // forget still reaches an archived row.
    expect(registry.gcSessions({ forget: true }).ids).toEqual([dead])
    registry.shutdown()
  })
})

describe("session_gc MCP tool: background job", () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  async function connect(registry: ReturnType<typeof reg>) {
    const jobsDir = mkdtempSync(join(tmpdir(), "session-gc-jobs-"))
    dirs.push(jobsDir)
    const { server } = await createMcpServer({ specs: [], name: "test", version: "0" })
    registerSessionTools(server, { registry, workspace: process.cwd(), sessionGcJobsDir: jobsDir })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    const client = new Client({ name: "test-client", version: "0" })
    await client.connect(clientTransport)
    const call = async (name: string, args: Record<string, unknown>) => {
      const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean }
      return { isError: r.isError, body: JSON.parse(r.content[0]!.text) as Record<string, unknown> }
    }
    return call
  }

  it("wait:false returns a jobId at once; session_gc_status returns the gc result when done", async () => {
    const registry = reg()
    const dead = spawnDead(registry)
    const call = await connect(registry)

    const started = await call("session_gc", { wait: false })
    expect(started.body["status"]).toBe("running")
    const jobId = started.body["jobId"] as string
    expect(jobId).toMatch(/^sgc_[0-9a-f]{8}$/)
    expect((started.body["followUp"] as { tool: string }).tool).toBe("session_gc_status")
    // Nothing archived before the reply: the pass runs after it.
    expect(registry.get(dead)?.archived).not.toBe(true)

    let status = await call("session_gc_status", { jobId })
    for (let i = 0; i < 100 && status.body["status"] !== "done"; i++) {
      await new Promise(res => setTimeout(res, 10))
      status = await call("session_gc_status", { jobId })
    }
    expect(status.body["status"]).toBe("done")
    expect(status.body["result"]).toEqual({ mode: "archived", ids: [dead], count: 1 })
    expect(registry.get(dead)?.archived).toBe(true)
    registry.shutdown()
  })

  it("the default wait:true still answers with the result inline", async () => {
    const registry = reg()
    const dead = spawnDead(registry)
    const call = await connect(registry)
    const res = await call("session_gc", {})
    expect(res.body).toEqual({ mode: "archived", ids: [dead], count: 1 })
    registry.shutdown()
  })

  it("session_gc_status on an unknown job is an error", async () => {
    const registry = reg()
    const call = await connect(registry)
    const r = await (async () => {
      try {
        return await call("session_gc_status", { jobId: "sgc_00000000" })
      } catch {
        return { isError: true, body: {} }
      }
    })()
    expect(r.isError).toBe(true)
    registry.shutdown()
  })
})
