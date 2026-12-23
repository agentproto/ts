/**
 * `app_run` with a `sequence` under the real detach wrapper, job registry and job tools, with the
 * real `registerAppTools`. Only the agent spawn and the wait for a session to end are scripted.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { mkdtemp, rm } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { defineApp } from "@agentproto/app"
import { defineAgent } from "@agentproto/agent"

import { registerAppTools } from "../../apps/tools.js"
import { createAppRegistry } from "../../apps/registry.js"
import { initDataRoot } from "../../apps/data-markers.js"
import type { AgentAdapterResolver } from "../../http/http-server.js"
import { createSessionsRegistry } from "../../sessions/sessions.js"
import { createSessionEventBus } from "../../sessions/event-bus.js"
import { HOST_DETACH_DEFAULT } from "../types.js"
import { resolveDetach } from "../detach-config.js"
import { createToolJobRegistry } from "../registry.js"
import { registerToolJobTools } from "../tools.js"
import type { DetachSetting, ToolJob } from "../types.js"
import { withToolDetach } from "../with-tool-detach.js"

/** A job may still be writing its result when a test ends: retry the removal instead of failing with ENOTEMPTY. */
const RM_OPTS = { recursive: true, force: true, maxRetries: 10, retryDelay: 25 } as const
const parse = (r: unknown): any => JSON.parse((r as { content: Array<{ text: string }> }).content[0]!.text)

/** Wall-clock bound (Date is not faked) for every wait on real I/O or on a settle. */
const DEADLINE_MS = 10_000
/** The request's own timeout (60 s) sits on the same fake clock: never advance it that far. */
const FAKE_CAP_MS = 30_000
const THRESHOLD_MS = HOST_DETACH_DEFAULT.afterMs
const yieldToIo = () => new Promise<void>(r => setImmediate(r))
/** Poll `cond` with setImmediate until it holds, bounded by DEADLINE_MS. `advanceMs` also moves a fake
 *  clock, for at most FAKE_CAP_MS in total. */
async function until(cond: () => boolean, advanceMs = 0): Promise<void> {
  const end = Date.now() + DEADLINE_MS
  let advanced = 0
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting for the condition")
    if (advanceMs > 0 && advanced < FAKE_CAP_MS) {
      await vi.advanceTimersByTimeAsync(advanceMs)
      advanced += advanceMs
    }
    await yieldToIo()
  }
}

/**
 * Drive the fake clock until a call answers, bounded by a wall-clock deadline. The job file is written
 * (real I/O, as slow as the machine) before the threshold timer is armed, so: only yield to I/O until
 * a timer of the threshold's length exists (seen directly on `setTimeout`, so the poll sleep or the
 * request timeout cannot be mistaken for it), then advance in steps, capped at FAKE_CAP_MS.
 */
async function answer(start: () => Promise<unknown>): Promise<unknown> {
  const spy = vi.spyOn(globalThis, "setTimeout")
  try {
    let out: unknown
    let done = false
    const tracked = start().then(r => {
      out = r
      done = true
    })
    const armed = (): boolean => spy.mock.calls.some(c => c[1] === THRESHOLD_MS)
    const end = Date.now() + DEADLINE_MS
    let advanced = 0
    while (!done && Date.now() < end) {
      if (armed() && advanced < FAKE_CAP_MS) {
        await vi.advanceTimersByTimeAsync(500)
        advanced += 500
      }
      await yieldToIo()
    }
    expect(done, "the call answered before the deadline").toBe(true)
    await tracked
    return out
  } finally {
    spy.mockRestore()
  }
}

async function buildApp(dir: string): Promise<void> {
  const agent = (id: string) => ({
    agent: defineAgent({ schema: "agent/v1", id, description: `${id} agent.`, model: "claude-sonnet-5" }),
    body: `You are ${id}.`,
  })
  await defineApp({ id: "@test/seq-app", name: "Seq App", agents: [agent("job-scout"), agent("job-tailor")] }).emit(dir)
}

describe("app_run sequence detach", { timeout: 30_000 }, () => {
  let dir: string
  let jobsDir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "app-run-detach-"))
    jobsDir = join(dir, "jobs")
  })
  afterEach(async () => {
    vi.useRealTimers()
    await rm(dir, RM_OPTS)
  })

  async function setup(
    opts: {
      config?: Record<string, DetachSetting>
      hostDefault?: DetachSetting
      /** Wait for a session to end: default ends at once. */
      gate?: boolean
      failSpawnFrom?: number
      bare?: boolean
    } = {},
  ) {
    initDataRoot(join(homedir(), ".agentproto", "app-data"))
    const appDir = join(dir, "app")
    await buildApp(appDir)
    let spawns = 0
    const startSession = vi.fn(async (_o: Record<string, unknown>) => {
      spawns++
      if (opts.failSpawnFrom !== undefined && spawns >= opts.failSpawnFrom) throw new Error("spawn refused")
      return { sessionId: `adapter_${spawns}`, send: async function* () {}, cancel: async () => {}, close: async () => {} }
    })
    const resolveAgentAdapter: AgentAdapterResolver = async slug =>
      slug === "claude-code" || slug === "mastra-agent" ? { startSession, commandPreview: "mock", agentManifestOption: "agent" } : null
    const releases: Array<() => void> = []
    const waitForSessionTerminal = vi.fn((_id: string) =>
      opts.gate ? new Promise<void>(resolve => releases.push(resolve)) : Promise.resolve(),
    )
    const sessions = createSessionsRegistry({ sessionEvents: createSessionEventBus(), persist: false })
    const appRegistry = createAppRegistry()
    const jobs = createToolJobRegistry({ dir: jobsDir })
    const reports: ToolJob[] = []
    jobs.onSettle(j => reports.push(j))
    const raw = new McpServer({ name: "t", version: "0" })
    const server = opts.bare
      ? raw
      : withToolDetach(raw, {
          callerSessionId: "sess_a",
          registry: jobs,
          resolve: resolveDetach,
          injectsArgument: () => false,
          settings: () => ({ ...(opts.config ? { config: opts.config } : {}), ...(opts.hostDefault ? { hostDefault: opts.hostDefault } : {}) }),
        })
    if (!opts.bare) registerToolJobTools(server, { registry: jobs, callerSessionId: "sess_a", stopWaitMs: 50 })
    registerAppTools(server, {
      registry: sessions,
      listRegisteredToolIds: async () => ["known_tool"],
      appRegistry,
      waitForSessionTerminal,
      resolveAgentAdapter,
      loadCatalogConfig: async () => ({ catalog: { defaultSource: false as const } }),
    })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await raw.connect(b)
    const client = new Client({ name: "c", version: "0" })
    await client.connect(a)
    await client.callTool({ name: "app_install", arguments: { dir: appDir } })
    const run = (args: Record<string, unknown>, signal?: AbortSignal) =>
      client.callTool({ name: "app_run", arguments: { appId: "@test/seq-app", ...args } }, undefined, signal ? { signal } : undefined)
    return { appRegistry, jobs, reports, client, run, startSession, releases, waitForSessionTerminal }
  }

  const seq = ["job-scout", "job-tailor"]

  it("a quick sequence is identical to today: the normal body, no job", async () => {
    const t = await setup()
    const out = parse(await t.run({ sequence: seq }))
    expect(out.status).toBe("succeeded")
    expect(out.sessions.map((s: { agentId: string }) => s.agentId)).toEqual(seq)
    expect(t.jobs.listByCaller("sess_a")).toHaveLength(0)
    expect(t.reports).toHaveLength(0)
  })

  it("past the threshold: one detached answer, then one report with the normal body", async () => {
    const t = await setup({ gate: true })
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const detached = parse(await answer(() => t.run({ sequence: seq })))
    expect(detached).toMatchObject({ detached: true, tool: "app_run" })
    expect(t.reports).toHaveLength(0)

    for (let i = 0; i < 2; i++) {
      await until(() => t.releases.length > i)
      t.releases[i]!()
    }
    await until(() => t.reports.length > 0)
    expect(t.reports).toHaveLength(1)
    const job = t.jobs.get(String(detached.jobId))!
    expect(job.status).toBe("done")
    const body = parse(job.result)
    expect(body.status).toBe("succeeded")
    expect(body.sessions.map((s: { agentId: string }) => s.agentId)).toEqual(seq)
    expect(t.startSession).toHaveBeenCalledTimes(2)
  })

  it("the non-waiting forms answer at once under a host default auto and never detach", async () => {
    const t = await setup({ hostDefault: { mode: "auto" }, gate: true })
    const concurrent = parse(await t.run({ agents: ["job-scout"] }))
    expect(concurrent.sessions).toHaveLength(1)
    const background = parse(await t.run({ sequence: seq, wait: false }))
    expect(background.status).toBe("running")
    expect(background.sessions).toHaveLength(1)
    expect(t.jobs.listByCaller("sess_a")).toHaveLength(0)
  })

  it("tool_job_cancel spawns no further agent, leaves the running session alone, and the run is not left running", async () => {
    const t = await setup({ config: { "agentproto/app_run": { mode: "always" } }, gate: true })
    const detached = parse(await t.run({ sequence: seq }))
    expect(detached).toMatchObject({ detached: true })
    await until(() => t.waitForSessionTerminal.mock.calls.length === 1)
    const cancelled = parse(await t.client.callTool({ name: "tool_job_cancel", arguments: { jobId: detached.jobId } }))
    expect(cancelled).toMatchObject({ cancelled: true, stopped: true })
    expect(String(cancelled.note)).toMatch(/No further agent will be spawned/)
    expect(String(cancelled.note)).toMatch(/agent_kill/)
    expect(String(cancelled.note)).toMatch(/app_stop/)
    expect(t.jobs.get(String(detached.jobId))?.status).toBe("cancelled")

    // The first agent's wait ending later must not spawn the second.
    t.releases.forEach(r => r())
    await new Promise<void>(r => setImmediate(r))
    expect(t.startSession).toHaveBeenCalledTimes(1)
    const runs = t.appRegistry.listRuns()
    expect(runs).toHaveLength(1)
    expect(runs[0]!.status).toBe("cancelled")
    expect(runs[0]!.sessions.map(s => s.agentId)).toEqual(["job-scout"])
    expect(runs[0]!.error).toMatch(/cancelled after 1 of 2/)
  })

  for (const bare of [false, true]) {
    it(`a request aborted before the threshold still spawns every agent and does not cancel the run (${bare ? "without" : "with"} the wrapper)`, async () => {
      const t = await setup({ gate: true, bare })
      const ctl = new AbortController()
      const call = t.run({ sequence: seq }, ctl.signal).catch(() => "aborted")
      await until(() => t.releases.length === 1)
      ctl.abort()
      expect(await call).toBe("aborted")
      t.releases[0]!()
      await until(() => t.releases.length === 2)
      t.releases[1]!()
      await until(() => t.appRegistry.listRuns().length === 1)
      expect(t.startSession).toHaveBeenCalledTimes(2)
      const run = t.appRegistry.listRuns()[0]!
      expect(run.status).toBe("succeeded")
      expect(run.sessions).toHaveLength(2)
    })
  }

  it("a spawn failure after the threshold is reported in the body", async () => {
    const t = await setup({ config: { "agentproto/app_run": { mode: "always" } }, failSpawnFrom: 2 })
    const detached = parse(await t.run({ sequence: seq }))
    await until(() => t.reports.length === 1)
    const body = parse(t.jobs.get(String(detached.jobId))!.result)
    expect(body.status).toBe("failed")
    expect(body.errors).toEqual([{ agentId: "job-tailor", error: expect.stringContaining("spawn refused") }])
  })

  it("a call with no caller session stays synchronous whatever the config says", () => {
    const r = resolveDetach({ targetId: "agentproto/app_run", tool: "app_run", args: { sequence: seq }, config: { "agentproto/app_run": { mode: "always" } } })
    expect(r).toMatchObject({ mode: "never", layer: "floor", reason: "no-caller" })
  })
})
