/**
 * The wrapper and a hand-over of its caller (docs/design/tool-call-detach.md, section 5, "Superseded caller"):
 * a call that had not detached ends with its request; the cap and `canDetach` read the job's current caller.
 */

import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { z } from "zod"

import { createSessionEventBus } from "../../sessions/event-bus.js"
import { createSessionsRegistry, type AgentSessionLike } from "../../sessions/sessions.js"
import { resolveDetach } from "../detach-config.js"
import { createToolJobRegistry, type ToolJobRegistryImpl } from "../registry.js"
import { registerToolJobTools } from "../tools.js"
import { MAX_OPEN_TOOL_JOBS_PER_SESSION, type ToolJob } from "../types.js"
import { withToolDetach } from "../with-tool-detach.js"
import { until } from "./wait-until.js"
import type { WaitDetachAdapter } from "../wait-adapters.js"

const text = (s: string) => ({ content: [{ type: "text" as const, text: s }] })

function idleAgent(sessionId: string): AgentSessionLike {
  return { sessionId, pid: process.pid, async *send() { yield { kind: "turn-end", reason: "completed" } }, async cancel() {}, async close() {} }
}

let tmp: string
const registries: ToolJobRegistryImpl[] = []
// The registry writes its records in the background: wait for them to land before the directory is removed.
afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(registries.splice(0).map(r => r.idle()))
  rmSync(tmp, { recursive: true, force: true })
})

async function setup(opts: { adapter?: WaitDetachAdapter } = {}) {
  tmp = mkdtempSync(join(tmpdir(), "wrapper-handover-"))
  const dir = join(tmp, "jobs")
  const bus = createSessionEventBus()
  const sessions = createSessionsRegistry({ persist: false, transcriptDir: tmp, sessionEvents: bus })
  const registry = createToolJobRegistry({ dir })
  registries.push(registry)
  const reports: ToolJob[] = []
  registry.onSettle(j => reports.push(j))
  // The daemon's wiring (`startToolJobs`): a superseded caller's jobs move to its successor.
  sessions.onSessionRetired(ev => {
    if (ev.cause === "continued" && ev.continuedTo) registry.moveCaller(ev.sessionId, ev.continuedTo)
  })
  const prev = sessions.spawnAgent({ workspaceSlug: "default", cwd: "/tmp", agentSession: idleAgent("acp-prev"), adapterSlug: "claude-code" })
  const raw = new McpServer({ name: "t", version: "0" })
  const server = withToolDetach(raw, {
    callerSessionId: prev.id,
    registry,
    resolve: resolveDetach,
    injectsArgument: () => true,
    settings: () => ({ config: { "agentproto/slow_tool": { mode: "auto", afterMs: 1000 }, "agentproto/tool_job_get": { mode: "always" } } }),
    waitAdapterOf: () => opts.adapter,
  })
  let release: () => void = () => {}
  const gate = new Promise<void>(r => (release = r))
  let started = false
  let handlerSignal: AbortSignal | undefined
  server.tool("slow_tool", "slow", { x: z.string().optional() }, async (_a, extra) => {
    started = true
    handlerSignal = extra.signal
    await gate
    return text("done")
  })
  registerToolJobTools(server, { registry, callerSessionId: prev.id })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await raw.connect(b)
  const client = new Client({ name: "c", version: "0" })
  await client.connect(a)
  const supersede = () => sessions.spawnAgent({ workspaceSlug: "default", cwd: "/tmp", agentSession: idleAgent("acp-next"), adapterSlug: "claude-code", resumedFrom: prev.id })
  return { dir, sessions, registry, reports, client, prev, supersede, release: () => release(), isStarted: () => started, signal: () => handlerSignal }
}

describe("the wrapper and a hand-over of its caller", { timeout: 30_000 }, () => {
  it("a call that had not detached ends with its request: dropped, nothing open or counted under either session, no report", async () => {
    const t = await setup()
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const ctl = new AbortController()
    const call = t.client.callTool({ name: "slow_tool", arguments: {} }, undefined, { signal: ctl.signal }).then(
      () => "returned",
      () => "aborted",
    )
    await until(() => expect(t.isStarted()).toBe(true))
    const next = t.supersede()
    expect(t.sessions.get(t.prev.id)?.continuedTo).toBe(next.id)
    // A restart closes the old request.
    ctl.abort()
    expect(await call).toBe("aborted")
    await until(() => expect(t.signal()?.aborted).toBe(true))
    expect(t.registry.openCount(t.prev.id)).toBe(0)
    expect(t.registry.openCount(next.id)).toBe(0)
    expect(t.registry.listByCaller(t.prev.id)).toEqual([])
    expect(t.registry.listByCaller(next.id)).toEqual([])
    t.release()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(t.reports).toEqual([])
    // No record was ever written: the jobs directory does not even exist.
    expect(existsSync(t.dir) ? readdirSync(t.dir) : []).toEqual([])
  })

  it("the cap is read on the job's current caller: a job moved to a full successor stays synchronous with the cap note", async () => {
    const t = await setup()
    const next = t.supersede()
    // The successor already holds 16 open jobs.
    for (let i = 0; i < MAX_OPEN_TOOL_JOBS_PER_SESSION; i++) {
      const j = t.registry.start({ callerSessionId: next.id, tool: "x", targetId: "agentproto/x", run: () => new Promise(() => {}) })
      await t.registry.markDetached(j.job.id)
    }
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const call = t.client.callTool({ name: "slow_tool", arguments: {} })
    await until(() => expect(t.isStarted()).toBe(true))
    // The call is inside the threshold; its job is handed over (the request survived).
    t.registry.moveCaller(t.prev.id, next.id)
    await vi.advanceTimersByTimeAsync(1_000)
    t.release()
    const out = (await call) as { content: Array<{ text: string }>; _meta?: Record<string, unknown> }
    expect(out.content[0]!.text).toBe("done")
    expect(out._meta?.["io.agentproto/detach"]).toMatchObject({ detached: false, reason: "job-cap" })
    expect(t.registry.openCount(next.id)).toBe(MAX_OPEN_TOOL_JOBS_PER_SESSION)
  })

  it("canDetach is asked about the job's current caller", async () => {
    const asked: string[] = []
    const t = await setup({
      adapter: { subscribe: async () => undefined, unsubscribe: async () => undefined, canDetach: (_a, caller) => (asked.push(caller), false) },
    })
    const next = t.supersede()
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const call = t.client.callTool({ name: "slow_tool", arguments: {} })
    await until(() => expect(t.isStarted()).toBe(true))
    t.registry.moveCaller(t.prev.id, next.id)
    await vi.advanceTimersByTimeAsync(1_000)
    t.release()
    await call
    expect(asked).toEqual([next.id])
  })
})
