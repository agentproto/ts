/**
 * `agent_start` with `wait: true` under the detach wrapper (docs/design/tool-call-detach.md, 5.4).
 * Through the real registered tool, the real wrapper and job registry, a fake adapter whose turns
 * and spawn are gated by the test. Only `setTimeout` is faked: the threshold is advanced by hand.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdirSync, readFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"

import { registerAgentTools } from "../../agent-tools.js"
import type { AgentAdapterResolver } from "../../http/http-server.js"
import { wireSupervisorNotify } from "../../orchestration/supervisor-notify.js"
import { createSessionEventBus } from "../../sessions/event-bus.js"
import { createSessionsRegistry, type AgentSessionLike, type AgentStreamEvent, type SessionsRegistry } from "../../sessions/sessions.js"
import { BUILTIN_DETACH_RUN_TOOLS, isBuiltinDetachTool, isDetachRunTool, resolveDetach } from "../detach-config.js"
import { createToolJobRegistry } from "../registry.js"
import { buildAgentStartResponseBody } from "../../tools/agent-start/response.js"
import { buildReportBlock } from "../report.js"
import { redactJobArgs } from "../install.js"
import { cancelJobsOnSessionKill } from "../session-state.js"
import { registerToolJobTools } from "../tools.js"
import type { DetachSetting, ToolJob } from "../types.js"
import { withToolDetach } from "../with-tool-detach.js"

const parse = (r: unknown): Record<string, unknown> => JSON.parse((r as { content: Array<{ text: string }> }).content[0]!.text) as Record<string, unknown>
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
  jobs: ReturnType<typeof createToolJobRegistry>
  jobsDir: string
  /** Messages the supervisor-notify subscriber sent to the parent. */
  notices: unknown[]
  turn: Gate
  spawnGate: Gate
  state: { cancelled: number; closed: number; sends: number; started: number; failSpawn: string | undefined }
  callerId: string
  start: (args: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>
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
  const events = createSessionEventBus()
  const sessions = createSessionsRegistry({ persist: false, sessionEvents: events })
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
  // Under `home`, which afterEach removes.
  const jobsDir = join(home, `tool-jobs-${Math.random().toString(16).slice(2)}`)
  mkdirSync(jobsDir, { recursive: true })
  const jobs = createToolJobRegistry({ dir: jobsDir })
  // The real kill hook of the daemon, and the real supervisor-notify subscriber.
  cleanups.push(cancelJobsOnSessionKill(jobs, events))
  const notices: unknown[] = []
  cleanups.push(
    wireSupervisorNotify({
      registry: { get: id => sessions.get(id), sendMessage: async msg => void notices.push(msg) },
      sessionEvents: events,
    }),
  )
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
          redactArgs: redactJobArgs,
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
    jobs,
    jobsDir,
    notices,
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

/** Yield to real I/O (setImmediate is not faked) until `cond` holds. Bounded by a wall-clock deadline (Date is not faked), so a bug fails instead of hanging. */
const until = async (cond: () => boolean): Promise<void> => {
  for (const end = Date.now() + 4_000; Date.now() < end && !cond(); ) await new Promise<void>(r => setImmediate(r))
  if (!cond()) throw new Error("condition never became true")
}
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

describe("run table entry", () => {
  it("agent_start waits exactly when the handler does: wait: true and any truthy prompt", () => {
    const e = BUILTIN_DETACH_RUN_TOOLS.agent_start!
    expect(e.setting).toEqual({ mode: "auto" })
    expect(e.waits({ wait: true, prompt: "go" })).toBe(true)
    expect(e.waits({ wait: true, prompt: { type: "text", text: "go" } })).toBe(true)
    expect(e.waits({ wait: true, prompt: [{ type: "text", text: "go" }] })).toBe(true)
    expect(e.waits({ wait: true, prompt: "  " })).toBe(true)
    expect(e.waits({ wait: true })).toBe(false)
    expect(e.waits({ wait: true, prompt: "" })).toBe(false)
    expect(e.waits({ wait: false, prompt: "go" })).toBe(false)
    expect(e.waits({ prompt: "go" })).toBe(false)
    expect(e.waits({ wait: "true", prompt: "go" })).toBe(false)
  })
})

describe("agent_start wait: true under the detach wrapper", () => {
  it("detaches a turn longer than the threshold, keeps the child, then reports once with the normal body", async () => {
    const s = await setup()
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
    const s = await setup()
    s.turn.open()
    const res = parse(await s.start({ wait: true }))
    expect(res.detached).toBeUndefined()
    expect(typeof res.id).toBe("string")
    expect(res.output).toEqual(expect.arrayContaining([expect.stringContaining("child says hello")]))
    expect(s.reports).toHaveLength(0)
    const tool = (await s.client.listTools()).tools.find(t => t.name === "agent_start")!
    expect((tool._meta as { ui?: { resourceUri?: string } } | undefined)?.ui?.resourceUri).toBeTruthy()
  })

  it("the quick answer has the same keys and the same output as an unwrapped server", async () => {
    const wrapped = await setup()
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
    const s = await setup({ slowSpawn: true })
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
    const s = await setup()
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
      const s = await setup({ wrap })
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

  it("a content-block prompt detaches like a string prompt", async () => {
    const s = await setup()
    const call = s.start({ wait: true, prompt: { type: "text", text: "go" } })
    await s.advance(AFTER_MS)
    const detached = parse(await call)
    expect(detached).toMatchObject({ detached: true, tool: "agent_start" })
    s.turn.open()
    await until(() => s.reports.length === 1)
    expect(parse(s.reports[0]!.result).output).toEqual(expect.arrayContaining([expect.stringContaining("child says hello")]))
  })

  it("the caller killed after the call detached: the job is cancelled silently, the child is left as without the wrapper", async () => {
    const seen: Array<{ child: string | undefined; closed: number; cancelled: number; jobStatus?: string; reason?: string }> = []
    for (const wrap of [true, false]) {
      const s = await setup({ wrap })
      const call = s.start({ wait: true })
      await s.advance(AFTER_MS)
      let jobId: string | undefined
      if (wrap) jobId = parse(await call).jobId as string
      else void call.catch(() => undefined)
      await until(() => s.state.sends > 0)
      s.sessions.kill(s.callerId)
      await flush()
      const child = s.sessions.list().find(d => d.id !== s.callerId)
      const job = jobId ? s.jobs.get(jobId) : undefined
      seen.push({ child: child?.status, closed: s.state.closed, cancelled: s.state.cancelled, jobStatus: job?.status, reason: job?.failureReason })
      // Let the child's turn end: nothing is reported to the dead caller.
      s.turn.open()
      await flush()
      expect(s.reports).toHaveLength(0)
      expect(s.notices).toHaveLength(0)
    }
    expect(seen[0]).toMatchObject({ jobStatus: "cancelled", reason: "session-killed" })
    expect({ ...seen[0], jobStatus: undefined, reason: undefined }).toEqual({ ...seen[1], jobStatus: undefined, reason: undefined })
  })

  it("nothing prompts the parent at the child's turn end by default", async () => {
    const s = await setup()
    const call = s.start({ wait: true })
    await s.advance(AFTER_MS)
    await call
    s.turn.open()
    await until(() => s.reports.length === 1)
    expect(s.notices).toHaveLength(0)
  })

  it("notifyParent turn-end on a detached waiting spawn is an explicit second prompt, besides the report", async () => {
    const s = await setup()
    const call = s.start({ wait: true, notifyParent: ["turn-end"] })
    await s.advance(AFTER_MS)
    expect(parse(await call)).toMatchObject({ detached: true })
    s.turn.open()
    await until(() => s.reports.length === 1 && s.notices.length === 1)
    const child = s.sessions.list().find(d => d.id !== s.callerId)!
    expect(JSON.stringify(s.notices[0])).toContain(child.id)
    expect(s.reports).toHaveLength(1)
  })

  it("the job file written on disk holds no credential-bearing argument and not the prompt", async () => {
    const s = await setup()
    const call = s.start({
      wait: true,
      prompt: "FAKE-PROMPT-TEXT",
      label: "worker",
      mcpServers: [{ name: "m", transport: "http", ref: "http://127.0.0.1:1/x", headers: { "X-Thing": "FAKE-HEADER-VALUE" }, env: { DATABASE_URL: "FAKE-ENV-VALUE" } }],
      options: { custom: "FAKE-OPTION-VALUE" },
      notifyUrl: "https://example.invalid/hook/FAKE-URL-PATH",
    })
    await s.advance(AFTER_MS)
    const detached = parse(await call)
    const onDisk = readFileSync(join(s.jobsDir, `${detached.jobId as string}.json`), "utf8")
    for (const fake of ["FAKE-PROMPT-TEXT", "FAKE-HEADER-VALUE", "FAKE-ENV-VALUE", "FAKE-OPTION-VALUE", "FAKE-URL-PATH"]) expect(onDisk).not.toContain(fake)
    const stored = JSON.parse(onDisk) as { args: Record<string, unknown> }
    expect(stored.args).toMatchObject({ wait: true, label: "worker", prompt: "[16 characters, not stored]" })
    expect(stored.args.omitted).toEqual(expect.arrayContaining(["mcpServers", "options", "notifyUrl"]))
    s.turn.open()
  })

  it("the report keeps the output when the descriptor is large", async () => {
    const s = await setup()
    const child = s.sessions.get(s.sessions.spawnAgent({ workspaceSlug: "default", cwd: "/tmp", agentSession: { sessionId: "a", async *send() {}, async cancel() {}, async close() {} }, adapterSlug: "mock" }).id)!
    const big = {
      ...child,
      worktreePath: "/w/".padEnd(120, "p"),
      mainRepoPath: "/m/".padEnd(120, "m"),
      agentsMd: "/a/".padEnd(120, "a"),
      rulesMd: "/r/".padEnd(120, "r"),
      title: "t".repeat(120),
      worktreePreparation: { sources: "ready" as const, deps: "failed" as const, typescript: "queued" as const, message: "m".repeat(500) },
      meta: { note: "n".repeat(300) },
    }
    const answer = { output: ["the child answer line"] }
    const bodyOf = (lead: boolean) => {
      const body = buildAgentStartResponseBody(big, { ...answer, warnings: ["w".repeat(400)] })
      return lead ? body : { ...Object.fromEntries(Object.entries(body).filter(([k]) => k !== "output")), output: answer.output }
    }
    const report = (body: Record<string, unknown>) =>
      buildReportBlock({ id: "tj_00000000", status: "done", callerSessionId: s.callerId, tool: "agent_start", targetId: "agentproto/agent_start", startedAt: new Date().toISOString(), result: { content: [{ type: "text", text: JSON.stringify(body) }] } })
    expect(JSON.stringify(bodyOf(false)).length).toBeGreaterThan(2_000)
    // The descriptor first, as the answer used to be built: the output is cut away.
    expect(report(bodyOf(false))).not.toContain("the child answer line")
    // The real body: id and output lead, so the report carries them.
    const real = report(bodyOf(true))
    expect(Object.keys(bodyOf(true)).slice(0, 2)).toEqual(["id", "output"])
    expect(real).toContain("the child answer line")
    expect(real).toContain(`"id":"${child.id}"`)
  })
})
