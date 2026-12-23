/**
 * conversation_run and jury_run with `wait: true` under the detach wrapper: plain jobs. Through the
 * registered tools, the wrapper and the job registry, with a fake runner (design 5.4).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, readdirSync } from "node:fs"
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
import { createToolJobRegistry } from "../registry.js"
import { registerToolJobTools } from "../tools.js"
import type { DetachSetting, ToolJob } from "../types.js"
import { withToolDetach } from "../with-tool-detach.js"

const parse = (r: unknown): any => JSON.parse((r as { content: Array<{ text: string }> }).content[0]!.text)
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

async function harness(kit: Kit, settings: { hostDefault?: DetachSetting } = {}) {
  const raw = new McpServer({ name: "t", version: "0" })
  const dir = mkdtempSync(join(tmpdir(), "tj-"))
  const registry = createToolJobRegistry({ dir })
  const reports: ToolJob[] = []
  registry.onSettle(j => reports.push(j))
  const server = withToolDetach(raw, {
    callerSessionId: "sess_a",
    registry,
    resolve: resolveDetach,
    injectsArgument: t => isBuiltinDetachTool(t),
    wrapsUiTool: t => isDetachRunTool(t),
    settings: () => ({ hostDefault: { mode: "never", afterMs: AFTER_MS }, ...settings }),
  })
  registerToolJobTools(server, { registry, callerSessionId: "sess_a", stopWaitMs: 10 })
  const fake = kit.mount(server)
  const [a, b] = InMemoryTransport.createLinkedPair()
  await raw.connect(b)
  const client = new Client({ name: "c", version: "0" })
  await client.connect(a)
  return { client, registry, reports, dir, fake }
}

/** Drive the fake clock until the call answers (the threshold timer is the only one faked). */
async function answer(p: Promise<unknown>): Promise<unknown> {
  let out: unknown
  let done = false
  const tracked = p.then(r => {
    out = r
    done = true
  })
  for (let i = 0; i < 200 && !done; i++) {
    await vi.advanceTimersByTimeAsync(AFTER_MS)
    await new Promise<void>(r => setImmediate(r))
  }
  await tracked
  return out
}

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !cond(); i++) {
    await vi.advanceTimersByTimeAsync(5)
    await new Promise<void>(r => setImmediate(r))
  }
  expect(cond()).toBe(true)
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
})
afterEach(() => {
  vi.useRealTimers()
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
    const cancelled = client.callTool({ name: "tool_job_cancel", arguments: { jobId: res.jobId } })
    const out = parse(await answer(cancelled))
    expect(out).toMatchObject({ cancelled: true, stopped: false })
    expect(fake.cancel).not.toHaveBeenCalled()
    fake.finish(kit.run("done") as never)
    await vi.advanceTimersByTimeAsync(5)
    expect(fake.cancel).not.toHaveBeenCalled()
    expect(reports.every(r => r.status === "cancelled")).toBe(true)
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
