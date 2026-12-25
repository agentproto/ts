/**
 * `device_prompt` with `wait` under the real detach wrapper, job registry and job tools. Only the
 * remote host is scripted: a fake `HostRegistry` whose session is busy until the test says so.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { registerDeviceTools } from "../../devices/tools.js"
import type { DeviceRegistry } from "../../devices/registry.js"
import type { ForwardHttpRequest, ForwardHttpResponse, HostRegistry } from "../../host-registry.js"
import { isUpstreamCallOf } from "../install.js"
import { HOST_DETACH_DEFAULT } from "../types.js"
import { resolveDetach } from "../detach-config.js"
import { createToolJobRegistry, type ToolJobRegistryImpl } from "../registry.js"
import { registerToolJobTools } from "../tools.js"
import type { DetachSetting, ToolJob } from "../types.js"
import { withToolDetach } from "../with-tool-detach.js"

const parse = (r: unknown): Record<string, unknown> =>
  JSON.parse((r as { content: Array<{ text: string }> }).content[0]!.text) as Record<string, unknown>

const json = (status: number, body: unknown): ForwardHttpResponse => ({
  status,
  headers: {},
  body: new Uint8Array(Buffer.from(JSON.stringify(body))),
})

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

describe("device_prompt detach", { timeout: 30_000 }, () => {
  let tmp: string
  const registries: ToolJobRegistryImpl[] = []
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "device-detach-"))
  })
  // The registry writes its records in the background: wait for them to land before the directory is removed.
  afterEach(async () => {
    vi.useRealTimers()
    await Promise.all(registries.splice(0).map(r => r.idle()))
    rmSync(tmp, { recursive: true, force: true })
  })

  async function setup(settings: { config?: Record<string, DetachSetting>; hostDefault?: DetachSetting } = {}, bare = false) {
    const remote = { busy: true, getStatus: 200, dialError: undefined as Error | undefined, gets: 0, posts: 0 }
    const forwardHttp = vi.fn(async (_target: string, req: ForwardHttpRequest): Promise<ForwardHttpResponse> => {
      if (req.method === "POST") {
        remote.posts++
        return json(202, { ok: true })
      }
      remote.gets++
      if (remote.dialError) throw remote.dialError
      if (remote.getStatus !== 200) return json(remote.getStatus, { message: "gone" })
      return json(200, { alive: true, busy: remote.busy, promptQueue: [] })
    })
    const hosts: HostRegistry = {
      add: vi.fn(),
      list: vi.fn(async () => []),
      rename: vi.fn(async () => false),
      revoke: vi.fn(async () => false),
      isOnline: () => false,
      forwardHttp,
      forwardHttpStream: vi.fn(),
      getSessionsSnapshot: () => undefined,
      snapshotNow: vi.fn(async () => false),
      markEnded: vi.fn(async () => false),
      sweep: vi.fn(async () => {}),
      start: vi.fn(async () => {}),
    }
    const registry: DeviceRegistry = {
      list: vi.fn(async () => []),
      rename: vi.fn(async () => false),
      revoke: vi.fn(async () => false),
      add: vi.fn(),
      forwardHttp: vi.fn(),
    }
    const jobs = createToolJobRegistry({ dir: join(tmp, "jobs") })
    registries.push(jobs)
    const reports: ToolJob[] = []
    jobs.onSettle(j => reports.push(j))
    const raw = new McpServer({ name: "t", version: "0" })
    const server = bare
      ? raw
      : withToolDetach(raw, {
          callerSessionId: "sess_a",
          registry: jobs,
          resolve: resolveDetach,
          injectsArgument: () => false,
          isUpstreamCall: isUpstreamCallOf,
          settings: () => settings,
        })
    if (!bare) registerToolJobTools(server, { registry: jobs, callerSessionId: "sess_a", stopWaitMs: 50 })
    registerDeviceTools(server, { registry, hosts })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await raw.connect(b)
    const client = new Client({ name: "c", version: "0" })
    await client.connect(a)
    const prompt = (args: Record<string, unknown>, signal?: AbortSignal) =>
      client.callTool({ name: "device_prompt", arguments: { target: "box", sessionId: "s1", prompt: "go", pollMs: 10, ...args } }, undefined, signal ? { signal } : undefined)
    return { remote, jobs, reports, client, prompt, forwardHttp }
  }

  it("a quick wait is identical to today: the normal body, no job", async () => {
    const t = await setup()
    t.remote.busy = false
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const pending = t.prompt({ wait: true })
    let quick: unknown
    void pending.then(v => (quick = v))
    await until(() => quick !== undefined, 10)
    expect(parse(quick)).toMatchObject({ ok: true })
    expect(t.jobs.listByCaller("sess_a").length).toBe(0)
    expect(t.reports).toHaveLength(0)
  })

  it("past the threshold: one detached answer, then one report carrying the normal body", async () => {
    const t = await setup()
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const detached = parse(await answer(() => t.prompt({ wait: true })))
    expect(detached).toMatchObject({ detached: true, tool: "device_prompt" })
    expect(t.reports).toHaveLength(0)

    t.remote.busy = false
    await until(() => t.reports.length > 0, 10)
    expect(t.reports).toHaveLength(1)
    const job = t.jobs.get(String(detached.jobId))!
    expect(job.status).toBe("done")
    expect(parse(job.result)).toMatchObject({ ok: true })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(t.reports).toHaveLength(1)
  })

  it("a call without wait answers at once under a host default auto and never detaches", async () => {
    const t = await setup({ hostDefault: { mode: "auto" } })
    const out = parse(await t.prompt({}))
    expect(out).toEqual({ ok: true })
    expect(t.remote.gets).toBe(0)
    expect(t.jobs.listByCaller("sess_a").length).toBe(0)
  })

  it("tool_job_cancel ends the poll at once, sleep included, and sends the host nothing more", async () => {
    const t = await setup({ config: { "agentproto/device_prompt": { mode: "always" } } })
    const detached = parse(await t.prompt({ wait: true, pollMs: 10_000 }))
    expect(detached).toMatchObject({ detached: true })
    const cancelled = parse(await t.client.callTool({ name: "tool_job_cancel", arguments: { jobId: detached.jobId } }))
    // The poll ended, but the remote turn goes on: a local abort proves nothing about it.
    expect(cancelled).toMatchObject({ cancelled: true, stopped: "unknown" })
    expect(String(cancelled.note)).toMatch(/Nothing was sent to the host/)
    expect(String(cancelled.note)).not.toMatch(/upstream/)
    expect(t.jobs.get(String(detached.jobId))?.status).toBe("cancelled")
    // The first poll never ran: the 10 s sleep was cut by the abort.
    expect(t.remote.gets).toBe(0)
    expect(t.remote.posts).toBe(1)
    // Nothing tells the host to stop: its turn goes on.
    expect(vi.mocked(t.forwardHttp)).toHaveBeenCalledTimes(1)
  })

  for (const bare of [false, true]) {
    it(`a request aborted before the threshold leaves the poll going (${bare ? "without" : "with"} the wrapper)`, async () => {
      const t = await setup({}, bare)
      const ctl = new AbortController()
      const call = t.prompt({ wait: true }, ctl.signal).catch(() => "aborted")
      await until(() => t.remote.gets > 1)
      ctl.abort()
      expect(await call).toBe("aborted")
      const after = t.remote.gets
      await until(() => t.remote.gets > after + 2)
      t.remote.busy = false // let the poll end
    })
  }

  it("a 404 from the host after the threshold is reported", async () => {
    const t = await setup({ config: { "agentproto/device_prompt": { mode: "always" } } })
    t.remote.getStatus = 404
    const detached = parse(await t.prompt({ wait: true }))
    await until(() => t.reports.length === 1)
    expect(parse(t.jobs.get(String(detached.jobId))!.result)).toMatchObject({ ok: false, status: 404 })
  })

  it("a dial error after the threshold is reported", async () => {
    const t = await setup({ config: { "agentproto/device_prompt": { mode: "always" } } })
    t.remote.dialError = new Error("dial failed")
    const detached = parse(await t.prompt({ wait: true }))
    await until(() => t.reports.length === 1)
    expect(parse(t.jobs.get(String(detached.jobId))!.result)).toMatchObject({ ok: false, message: "dial failed" })
  })

  it("only a waiting device_prompt counts as work that goes on elsewhere", () => {
    expect(isUpstreamCallOf("device_prompt", { wait: true })).toBe(true)
    expect(isUpstreamCallOf("device_prompt", {})).toBe(false)
    expect(isUpstreamCallOf("app_run", { sequence: ["a"] })).toBe(false)
  })
})
