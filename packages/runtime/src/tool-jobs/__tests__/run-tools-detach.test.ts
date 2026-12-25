/**
 * conversation_run and jury_run with `wait: true` under the detach wrapper: plain jobs. Through the
 * registered tools, the wrapper and the job registry, with a fake runner (design 5.4).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import type { ConversationRequest } from "@agentproto/conversation"
import type { JuryRequest } from "@agentproto/jury"

import { conversationRunView, registerConversationTools } from "../../conversations/conversation-tools.js"
import type { ConversationRun, ConversationRunner } from "../../conversations/conversation-runner.js"
import { juryRunView, registerJuryTools } from "../../orchestration/jury-tools.js"
import type { JuryRun, JuryRunner } from "../../orchestration/jury-runner.js"
import { isBuiltinDetachTool, isDetachRunTool, resolveDetach } from "../detach-config.js"
import { createToolJobRegistry, type ToolJobRegistryImpl } from "../registry.js"
import { registerToolJobTools } from "../tools.js"
import type { DetachSetting, ToolJob } from "../types.js"
import { withToolDetach } from "../with-tool-detach.js"

const parse = (r: unknown): Record<string, unknown> => JSON.parse((r as { content: Array<{ text: string }> }).content[0]!.text) as Record<string, unknown>
const AFTER_MS = 1000

interface Fake<R> {
  start: ReturnType<typeof vi.fn>
  cancel: ReturnType<typeof vi.fn>
  /** Settle the pending `wait` with this run. */
  finish: (run: R) => void
  failStart: (err: Error) => void
}

interface Kit {
  tool: "conversation_run" | "jury_run"
  idKey: "conversationId" | "juryId"
  cancelTool: string
  /** The run, in the given state. */
  run: (status: "running" | "done" | "failed") => unknown
  view: (run: never) => Record<string, unknown>
  mount: (server: McpServer) => Fake<never>
}

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const juryRun = (status: JuryRun["status"]): JuryRun => ({
  juryId: "jury-1",
  status,
  startedAt: "2026-12-23T10:00:00.000Z",
  request: {} as JuryRequest,
  sessionIds: ["s1"],
  roundsCompleted: status === "running" ? 0 : 2,
  journalPath: "/tmp/j.jsonl",
  ...(status === "failed" ? { error: "juror crashed" } : {}),
})

const convRun = (status: ConversationRun["status"]): ConversationRun => ({
  conversationId: "conv-1",
  mode: "run",
  status,
  startedAt: "2026-12-23T10:00:00.000Z",
  request: {} as ConversationRequest,
  spentUsd: 0,
  sessionIds: ["s1"],
  turnsCompleted: status === "running" ? 0 : 3,
  journalPath: "/tmp/c.jsonl",
  ...(status === "failed" ? { error: "seat crashed" } : {}),
})

const kits: Kit[] = [
  {
    tool: "jury_run",
    idKey: "juryId",
    cancelTool: "jury_cancel",
    run: s => juryRun(s),
    view: run => juryRunView(run),
    mount(server) {
      const gate = deferred<JuryRun | undefined>()
      const start = vi.fn(async () => juryRun("running"))
      const cancel = vi.fn(async () => juryRun("cancelled"))
      const runner: JuryRunner = {
        start,
        cancel,
        get: async () => undefined,
        list: async () => [],
        wait: () => gate.promise,
        recoverInterrupted: async () => [],
      }
      registerJuryTools(server, { runner, callerSessionId: "sess_a" })
      return { start, cancel, finish: run => gate.resolve(run as JuryRun), failStart: err => start.mockImplementation(() => Promise.reject(err)) }
    },
  },
  {
    tool: "conversation_run",
    idKey: "conversationId",
    cancelTool: "conversation_cancel",
    run: s => convRun(s),
    view: run => conversationRunView(run),
    mount(server) {
      const gate = deferred<ConversationRun | undefined>()
      const start = vi.fn(async () => convRun("running"))
      const cancel = vi.fn(async () => convRun("cancelled"))
      const runner: ConversationRunner = {
        start,
        cancel,
        open: async () => convRun("open"),
        turn: async () => ({}),
        state: () => undefined,
        close: async () => convRun("done"),
        get: async () => undefined,
        list: async () => [],
        wait: () => gate.promise,
        recoverInterrupted: async () => [],
      }
      registerConversationTools(server, { runner, callerSessionId: "sess_a" })
      return { start, cancel, finish: run => gate.resolve(run as ConversationRun), failStart: err => start.mockImplementation(() => Promise.reject(err)) }
    },
  },
]

const tempDirs: string[] = []
const registries: ToolJobRegistryImpl[] = []

async function harness(kit: Kit, settings: { hostDefault?: DetachSetting; wakeable?: boolean } = {}) {
  const raw = new McpServer({ name: "t", version: "0" })
  const dir = mkdtempSync(join(tmpdir(), "tj-"))
  tempDirs.push(dir)
  const registry = createToolJobRegistry({ dir })
  registries.push(registry)
  const reports: ToolJob[] = []
  registry.onSettle(j => reports.push(j))
  const server = withToolDetach(raw, {
    callerSessionId: "sess_a",
    registry,
    resolve: resolveDetach,
    injectsArgument: t => isBuiltinDetachTool(t),
    wrapsUiTool: t => isDetachRunTool(t),
    ...(settings.wakeable === false ? { isCallerWakeable: () => false } : {}),
    settings: () => ({ hostDefault: settings.hostDefault ?? { mode: "never", afterMs: AFTER_MS } }),
  })
  registerToolJobTools(server, { registry, callerSessionId: "sess_a", stopWaitMs: 10 })
  const fake = kit.mount(server)
  const [a, b] = InMemoryTransport.createLinkedPair()
  await raw.connect(b)
  const client = new Client({ name: "c", version: "0" })
  await client.connect(a)
  return { client, registry, reports, dir, fake }
}

const DEADLINE_MS = 10_000
// Above the wall-clock deadline of the helpers below, so a slow machine fails on a message, not on the test timeout.
vi.setConfig({ testTimeout: 30_000 })

const yieldToIo = () => new Promise<void>(r => setImmediate(r))

/**
 * Drive the fake clock until the call answers, bounded by a wall-clock deadline (Date is not faked).
 * The job file is written (real I/O, as slow as the machine) before the threshold timer is armed,
 * and the request's own 60 s timeout sits on the same fake clock. So: only yield to I/O until a
 * second timer exists (the request's timeout plus the threshold or stop timer), then advance a
 * step; the total fake time advanced is capped well below 60 s whatever the machine's speed.
 */
async function answer(p: Promise<unknown>): Promise<unknown> {
  let out: unknown
  let done = false
  const tracked = p.then(r => {
    out = r
    done = true
  })
  const deadline = Date.now() + DEADLINE_MS
  let advanced = 0
  while (!done && Date.now() < deadline) {
    if (vi.getTimerCount() >= 2 && advanced < 30_000) {
      await vi.advanceTimersByTimeAsync(AFTER_MS)
      advanced += AFTER_MS
    }
    await yieldToIo()
  }
  expect(done, "the call answered before the deadline").toBe(true)
  await tracked
  return out
}

/** Wait for a condition on real I/O, bounded by a wall-clock deadline. No fake time is needed. */
async function until(cond: () => boolean): Promise<void> {
  const deadline = Date.now() + DEADLINE_MS
  while (!cond() && Date.now() < deadline) await yieldToIo()
  expect(cond()).toBe(true)
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
})
// The registry writes its records in the background: wait for them to land before the directory is removed.
afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(registries.splice(0).map(r => r.idle()))
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe("run table entries", () => {
  it("are in the table, wait only on `wait: true`", () => {
    for (const k of kits) {
      expect(isDetachRunTool(k.tool)).toBe(true)
      expect(resolveDetach({ targetId: `agentproto/${k.tool}`, tool: k.tool, callerSessionId: "s", args: { wait: true } })).toMatchObject({ mode: "auto", layer: "builtin" })
      expect(resolveDetach({ targetId: `agentproto/${k.tool}`, tool: k.tool, callerSessionId: "s", args: {} })).toMatchObject({ mode: "never", layer: "run-no-wait" })
    }
  })
})

describe.each(kits)("$tool with wait: true", kit => {
  it("past the threshold: detached, run not cancelled, one report with the blocking view", async () => {
    const { client, registry, reports, fake } = await harness(kit)
    const res = parse(await answer(client.callTool({ name: kit.tool, arguments: { request: {}, wait: true } })))
    expect(res).toMatchObject({ detached: true, tool: kit.tool })
    expect(reports).toHaveLength(0)

    const done = kit.run("done")
    fake.finish(done as never)
    await until(() => reports.length > 0)
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({ id: res.jobId, status: "done" })
    expect(parse(reports[0]!.result)).toEqual(JSON.parse(JSON.stringify(kit.view(done as never))))
    expect((reports[0]!.result as { isError?: boolean }).isError).toBeUndefined()
    expect(fake.cancel).not.toHaveBeenCalled()
    expect(registry.listByCaller("sess_a")).toHaveLength(1)
  })

  it("a failed run is reported with isError", async () => {
    const { client, reports, fake } = await harness(kit)
    await answer(client.callTool({ name: kit.tool, arguments: { request: {}, wait: true } }))
    const failed = kit.run("failed")
    fake.finish(failed as never)
    await until(() => reports.length > 0)
    expect(reports).toHaveLength(1)
    expect(reports[0]!.result).toMatchObject({ isError: true })
    expect(parse(reports[0]!.result)).toMatchObject({ status: "failed" })
  })

  it("a start that throws after the threshold is reported with its error", async () => {
    const { client, reports, fake } = await harness(kit)
    const gate = deferred<never>()
    fake.start.mockImplementation(() => gate.promise)
    const res = parse(await answer(client.callTool({ name: kit.tool, arguments: { request: {}, wait: true } })))
    expect(res.detached).toBe(true)
    gate.reject(new Error("bad request"))
    await until(() => reports.length > 0)
    expect(reports).toHaveLength(1)
    expect(reports[0]!.result ?? reports[0]!.error).toBeDefined()
    expect(JSON.stringify(reports[0])).toContain("bad request")
    expect(fake.cancel).not.toHaveBeenCalled()
  })

  it("a call that settles before the threshold is identical to a never call and leaves no job", async () => {
    const { client, registry, reports, fake, dir } = await harness(kit)
    fake.finish(kit.run("done") as never)
    const quick = await client.callTool({ name: kit.tool, arguments: { request: {}, wait: true } })
    const never = await client.callTool({ name: kit.tool, arguments: { request: {}, wait: true, detach: "never" } })
    expect(quick).toEqual(never)
    expect(parse(quick)).toMatchObject({ status: "done" })
    expect(registry.listByCaller("sess_a")).toEqual([])
    expect(reports).toHaveLength(0)
    expect(readdirSync(dir).filter(f => f.endsWith(".json"))).toEqual([])
  })

  it("tool_job_cancel ends the job, not the run", async () => {
    const { client, reports, fake } = await harness(kit)
    const res = parse(await answer(client.callTool({ name: kit.tool, arguments: { request: {}, wait: true } })))
    const out = parse(await answer(client.callTool({ name: "tool_job_cancel", arguments: { jobId: res.jobId } })))
    expect(out).toMatchObject({ cancelled: true, stopped: false })
    expect(fake.cancel).not.toHaveBeenCalled()
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({ id: res.jobId, status: "cancelled" })
    fake.finish(kit.run("done") as never)
    await vi.advanceTimersByTimeAsync(50)
    await new Promise<void>(r => setImmediate(r))
    expect(fake.cancel).not.toHaveBeenCalled()
    expect(reports).toHaveLength(1)
  })

  it("resume with wait: true detaches and reports like a first call", async () => {
    const { client, reports, fake } = await harness(kit)
    const res = parse(await answer(client.callTool({ name: kit.tool, arguments: { resume: "prev-1", wait: true } })))
    expect(res).toMatchObject({ detached: true, tool: kit.tool })
    expect(fake.start).toHaveBeenCalledWith(expect.objectContaining({ resume: "prev-1" }))
    const done = kit.run("done")
    fake.finish(done as never)
    await until(() => reports.length > 0)
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({ id: res.jobId, status: "done" })
    expect(parse(reports[0]!.result)).toEqual(JSON.parse(JSON.stringify(kit.view(done as never))))
  })

  it("a caller that cannot be woken still blocks and gets the plain view", async () => {
    const { client, registry, reports, fake } = await harness(kit, { wakeable: false })
    const done = kit.run("done")
    let answered: unknown
    const pending = client.callTool({ name: kit.tool, arguments: { request: {}, wait: true } }).then(r => (answered = r))
    await vi.advanceTimersByTimeAsync(AFTER_MS * 5)
    await new Promise<void>(r => setImmediate(r))
    expect(answered).toBeUndefined()
    fake.finish(done as never)
    await pending
    expect(parse(answered)).toEqual(JSON.parse(JSON.stringify(kit.view(done as never))))
    expect(registry.listByCaller("sess_a")).toEqual([])
    expect(reports).toHaveLength(0)
  })
})

describe.each(kits)("$tool without wait", kit => {
  it("returns the run id at once, also under a host default auto", async () => {
    const { client, registry, fake } = await harness(kit, { hostDefault: { mode: "auto", afterMs: AFTER_MS } })
    const res = parse(await client.callTool({ name: kit.tool, arguments: { request: {} } }))
    expect(res).toMatchObject({ [kit.idKey]: expect.any(String), status: "running" })
    expect(res.detached).toBeUndefined()
    expect(registry.listByCaller("sess_a")).toEqual([])
    expect(fake.start).toHaveBeenCalledTimes(1)
  })
})
