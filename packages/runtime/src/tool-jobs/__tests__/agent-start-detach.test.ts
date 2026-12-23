/**
 * `agent_start` with `wait: true` under the detach wrapper (docs/design/tool-call-detach.md, 5.4).
 * Through the real registered tool, the real wrapper and job registry, a fake adapter whose turns
 * and spawn are gated by the test. Only `setTimeout` is faked: the threshold is advanced by hand.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"

import { registerAgentTools } from "../../agent-tools.js"
import type { AgentAdapterResolver } from "../../http/http-server.js"
import { createSessionsRegistry, type AgentSessionLike, type AgentStreamEvent, type SessionsRegistry } from "../../sessions/sessions.js"
import { BUILTIN_DETACH_RUN_TOOLS, isBuiltinDetachTool, isDetachRunTool, resolveDetach } from "../detach-config.js"
import { createToolJobRegistry } from "../registry.js"
import { registerToolJobTools } from "../tools.js"
import type { DetachSetting, ToolJob } from "../types.js"
import { withToolDetach } from "../with-tool-detach.js"

const parse = (r: unknown): any => JSON.parse((r as { content: Array<{ text: string }> }).content[0]!.text)
// The host default threshold: an unconfigured host gets the built-in `auto` at 15 s.
const AFTER_MS = 15_000

interface Gate {
  promise: Promise<void>
  open: () => void
}
const gate = (): Gate => {
  let open!: () => void
  const promise = new Promise<void>(r => (open = r))
  return { promise, open }
}

interface Setup {
  client: Client
  sessions: SessionsRegistry
  reports: ToolJob[]
  turn: Gate
  spawnGate: Gate
  state: { cancelled: number; closed: number; sends: number; started: number; failSpawn: string | undefined }
  callerId: string
  start: (args: Record<string, unknown>, signal?: AbortSignal) => Promise<any>
  advance: (ms: number) => Promise<void>
}

let home: string
let previousHome: string | undefined
const cleanups: Array<() => void> = []

beforeEach(async () => {
  previousHome = process.env.HOME
  home = await mkdtemp(join(tmpdir(), "agp-agent-start-detach-"))
  process.env.HOME = home
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
})
afterEach(async () => {
  vi.useRealTimers()
  for (const c of cleanups.splice(0)) c()
  if (previousHome === undefined) delete process.env.HOME
  else process.env.HOME = previousHome
  await rm(home, { recursive: true, force: true })
})

async function setup(opts: { config?: Record<string, DetachSetting>; hostDefault?: DetachSetting; wrap?: boolean; slowSpawn?: boolean } = {}): Promise<Setup> {
  const sessions = createSessionsRegistry({ persist: false })
  const turn = gate()
  const spawnGate = gate()
  if (!opts.slowSpawn) spawnGate.open()
  const state: Setup["state"] = { cancelled: 0, closed: 0, sends: 0, started: 0, failSpawn: undefined }
  const childSession = (): AgentSessionLike => ({
    sessionId: "adapter_child",
    async *send(): AsyncIterable<AgentStreamEvent> {
      state.sends += 1
      await turn.promise
      yield { kind: "text-delta", text: "child says hello\n" }
      yield { kind: "turn-end", reason: "completed" }
    },
    async cancel() {
      state.cancelled += 1
    },
    async close() {
      state.closed += 1
    },
  })
  const resolveAgentAdapter: AgentAdapterResolver = async () => ({
    startSession: (async () => {
      state.started += 1
      await spawnGate.promise
      if (state.failSpawn !== undefined) throw new Error(state.failSpawn)
      return childSession()
    }) as never,
    commandPreview: "mock-adapter",
  })
  const caller = sessions.spawnAgent({
    workspaceSlug: "default",
    cwd: "/tmp",
    agentSession: { sessionId: "adapter_caller", async *send() {}, async cancel() {}, async close() {} },
    adapterSlug: "mock",
  })

  const raw = new McpServer({ name: "agent-start-detach", version: "0.0.0" })
  const jobsDir = mkdtempSync(join(tmpdir(), "tj-"))
  const jobs = createToolJobRegistry({ dir: jobsDir })
  cleanups.push(() => rmSync(jobsDir, { recursive: true, force: true }))
  const reports: ToolJob[] = []
  jobs.onSettle(j => reports.push(j))
  const settings = { ...(opts.config ? { config: opts.config } : {}), ...(opts.hostDefault ? { hostDefault: opts.hostDefault } : {}) }
  const server =
    opts.wrap === false
      ? raw
      : withToolDetach(raw, {
          callerSessionId: caller.id,
          registry: jobs,
          resolve: input => resolveDetach(input),
          injectsArgument: tool => isBuiltinDetachTool(tool),
          wrapsUiTool: tool => isDetachRunTool(tool),
          settings: () => settings,
        })
  registerToolJobTools(server, { registry: jobs, callerSessionId: caller.id, stopWaitMs: 50 })
  registerAgentTools(server, {
    registry: sessions,
    resolveAgentAdapter,
    callerSessionId: caller.id,
    isSessionChatInstalled: () => true,
  })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await raw.connect(b)
  const client = new Client({ name: "c", version: "0" })
  await client.connect(a)
  cleanups.push(() => sessions.shutdown())
  return {
    client,
    sessions,
    reports,
    turn,
    spawnGate,
    state,
    callerId: caller.id,
    start: (args, signal) =>
      client.callTool({ name: "agent_start", arguments: { adapter: "mock", cwd: "/tmp", prompt: "go", ...args } }, undefined, signal ? { signal } : undefined),
    // The wrapper arms its timer before the adapter is asked to start: once the adapter was
    // reached, advancing the fake clock cannot miss the threshold.
    advance: async ms => {
      await until(() => state.started > 0)
      await vi.advanceTimersByTimeAsync(ms)
    },
  }
}

const AUTO: Record<string, DetachSetting> = {}
/** Yield to real I/O (setImmediate is not faked) until `cond` holds. Bounded by a wall-clock deadline (Date is not faked), so a bug fails instead of hanging. */
const until = async (cond: () => boolean): Promise<void> => {
  for (const end = Date.now() + 4_000; Date.now() < end && !cond(); ) await new Promise<void>(r => setImmediate(r))
  if (!cond()) throw new Error("condition never became true")
}
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

describe("run table entry", () => {
  it("agent_start waits only with wait: true and a prompt", () => {
    const e = BUILTIN_DETACH_RUN_TOOLS.agent_start!
    expect(e.setting).toEqual({ mode: "auto" })
    expect(e.waits({ wait: true, prompt: "go" })).toBe(true)
    expect(e.waits({ wait: true })).toBe(false)
    expect(e.waits({ wait: true, prompt: "  " })).toBe(false)
    expect(e.waits({ wait: false, prompt: "go" })).toBe(false)
    expect(e.waits({ prompt: "go" })).toBe(false)
    expect(e.waits({ wait: "true", prompt: "go" })).toBe(false)
  })
})

describe("agent_start wait: true under the detach wrapper", () => {
  it("detaches a turn longer than the threshold, keeps the child, then reports once with the normal body", async () => {
    const s = await setup({ config: AUTO })
    const call = s.start({ wait: true })
    await s.advance(AFTER_MS)
    const detached = parse(await call)
    expect(detached).toMatchObject({ detached: true, tool: "agent_start" })
    expect(typeof detached.jobId).toBe("string")

    // The child is alive and its turn is running: not killed, not cancelled.
    await until(() => s.state.sends > 0)
    const children = s.sessions.list().filter(d => d.id !== s.callerId)
    expect(children).toHaveLength(1)
    expect(children[0]!.parentSessionId).toBe(s.callerId)
    expect(children[0]!.status).toBe("running")
    expect(s.state.closed).toBe(0)
    expect(s.state.cancelled).toBe(0)
    expect(s.reports).toHaveLength(0)

    s.turn.open()
    await flush()
    await until(() => s.reports.length === 1)
    const job = s.reports[0]!
    expect(job).toMatchObject({ id: detached.jobId, status: "done", tool: "agent_start" })
    const body = parse(job.result)
    expect(body.id).toBe(children[0]!.id)
    expect(body.output).toEqual(expect.arrayContaining([expect.stringContaining("child says hello")]))
    expect(s.state.cancelled).toBe(0)
    expect(s.state.closed).toBe(0)
    // Exactly one report, even after more ticks.
    await flush()
    expect(s.reports).toHaveLength(1)
  })

  it("a quick turn answers as before, with the tool definition still carrying the UI", async () => {
    const s = await setup({ config: AUTO })
    s.turn.open()
    const res = parse(await s.start({ wait: true }))
    expect(res.detached).toBeUndefined()
    expect(typeof res.id).toBe("string")
    expect(res.output).toEqual(expect.arrayContaining([expect.stringContaining("child says hello")]))
    expect(s.reports).toHaveLength(0)
    const tool = (await s.client.listTools()).tools.find(t => t.name === "agent_start")!
    expect((tool._meta as { ui?: { resourceUri?: string } } | undefined)?.ui?.resourceUri).toBeTruthy()
  })

  it("the quick answer equals the one of an unwrapped server (modulo ids)", async () => {
    const wrapped = await setup({ config: AUTO })
    wrapped.turn.open()
    const a = parse(await wrapped.start({ wait: true }))
    const plain = await setup({ wrap: false })
    plain.turn.open()
    const b = parse(await plain.start({ wait: true }))
    const strip = (o: Record<string, unknown>) => Object.keys(o).sort()
    expect(strip(a)).toEqual(strip(b))
    expect(a.output).toEqual(b.output)
  })

  it("wait: false with a slow spawn answers with the session id, under a host default auto and a config auto", async () => {
    const s = await setup({
      slowSpawn: true,
      hostDefault: { mode: "auto", afterMs: AFTER_MS },
      config: { "agentproto/agent_start": { mode: "auto", afterMs: AFTER_MS } },
    })
    const call = s.start({ wait: false })
    await s.advance(AFTER_MS * 3)
    s.spawnGate.open()
    const res = parse(await call)
    expect(res.detached).toBeUndefined()
    expect(typeof res.id).toBe("string")
    expect(s.reports).toHaveLength(0)
    s.turn.open()
  })

  it("a spawn that fails after the threshold is reported with its error text", async () => {
    const s = await setup({ config: AUTO, slowSpawn: true })
    s.state.failSpawn = "adapter boot exploded"
    const call = s.start({ wait: true })
    await s.advance(AFTER_MS)
    const detached = parse(await call)
    expect(detached).toMatchObject({ detached: true, tool: "agent_start" })
    s.spawnGate.open()
    await flush()
    await until(() => s.reports.length === 1)
    expect(JSON.stringify(s.reports[0]!.result)).toContain("adapter boot exploded")
    expect(s.sessions.list().filter(d => d.id !== s.callerId)).toHaveLength(0)
  })

  it("answeredAsTask stays synchronous", async () => {
    const r = resolveDetach({
      targetId: "agentproto/agent_start",
      tool: "agent_start",
      args: { wait: true, prompt: "go" },
      callerSessionId: "sess_a",
      answeredAsTask: true,
    })
    expect(r).toMatchObject({ mode: "never", layer: "floor", reason: "agent-task" })
  })

  it("tool_job_cancel does not stop the child and says so", async () => {
    const s = await setup({ config: AUTO })
    const call = s.start({ wait: true })
    await s.advance(AFTER_MS)
    const detached = parse(await call)
    await until(() => s.state.sends > 0)
    const cancelCall = s.client.callTool({ name: "tool_job_cancel", arguments: { jobId: detached.jobId } })
    await s.advance(100)
    const cancel = parse(await cancelCall)
    expect(cancel).toMatchObject({ jobId: detached.jobId, cancelled: true, stopped: false })
    const child = s.sessions.list().find(d => d.id !== s.callerId)!
    expect(child.status).toBe("running")
    expect(s.state.closed).toBe(0)
    expect(s.state.cancelled).toBe(0)
    s.turn.open()
  })

  it("a caller whose request is aborted before the threshold leaves the child as it is without the wrapper", async () => {
    const outcomes: Array<{ status: string | undefined; closed: number; cancelled: number }> = []
    for (const wrap of [true, false]) {
      const s = await setup({ config: AUTO, wrap })
      const ctl = new AbortController()
      const call = s.start({ wait: true }, ctl.signal).catch(() => "aborted")
      await s.advance(AFTER_MS / 2)
      await until(() => s.sessions.list().some(d => d.id !== s.callerId))
      ctl.abort()
      expect(await call).toBe("aborted")
      await flush()
      const child = s.sessions.list().find(d => d.id !== s.callerId)
      outcomes.push({ status: child?.status, closed: s.state.closed, cancelled: s.state.cancelled })
      s.turn.open()
    }
    expect(outcomes[0]).toEqual(outcomes[1])
    expect(outcomes[0]!.status).toBe("running")
  })
})
