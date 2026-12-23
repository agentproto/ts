import { afterEach, describe, expect, it, vi } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { z } from "zod"
import { mkdtempSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { resolveDetach } from "../detach-config.js"
import { createToolJobRegistry } from "../registry.js"
import { registerToolJobTools } from "../tools.js"
import type { DetachSetting, ToolJob } from "../types.js"
import {
  isWaitRelease,
  registerWaitAdapter,
  waitAdapterOf,
  WaitReleasedError,
  type ToolJobHandle,
  type WaitDetachAdapter,
} from "../wait-adapters.js"
import { handlerStopped, withToolDetach } from "../with-tool-detach.js"

const parse = (r: unknown): any => JSON.parse((r as { content: Array<{ text: string }> }).content[0]!.text)
const text = (s: string) => ({ content: [{ type: "text" as const, text: s }] })

interface Deferred<T> {
  promise: Promise<T>
  resolve: (v: T) => void
}
function deferred<T>(): Deferred<T> {
  let resolve: (v: T) => void = () => {}
  const promise = new Promise<T>(r => (resolve = r))
  return { promise, resolve }
}

/** An adapter that records every call. */
function fakeAdapter(opts: { failWith?: Error; throwSync?: Error; canDetach?: () => boolean } = {}) {
  const subscribed: Array<{ args: Record<string, unknown>; job: ToolJobHandle }> = []
  const unsubscribed: string[] = []
  const adapter: WaitDetachAdapter = {
    subscribe(args, job) {
      subscribed.push({ args, job })
      if (opts.throwSync) throw opts.throwSync
      return opts.failWith ? Promise.reject(opts.failWith) : Promise.resolve()
    },
    unsubscribe(job) {
      unsubscribed.push(job.jobId)
      return Promise.resolve()
    },
    ...(opts.canDetach ? { canDetach: opts.canDetach } : {}),
  }
  return { adapter, subscribed, unsubscribed }
}

interface Harness {
  client: Client
  registry: ReturnType<typeof createToolJobRegistry>
  reports: ToolJob[]
  dir: string
  /** Handler state, by tool. */
  signals: Record<string, AbortSignal | undefined>
  handlerEnded: Record<string, boolean>
  /** Resolve the pending waiter of a tool with a value (an event). */
  fire: (tool: string, value: string) => void
  started: Deferred<void>
}

async function harness(opts: {
  adapter?: WaitDetachAdapter
  adapterTools?: string[]
  mode?: DetachSetting
  caller?: string
  registry?: ReturnType<typeof createToolJobRegistry>
  dir?: string
}): Promise<Harness> {
  const raw = new McpServer({ name: "t", version: "0" })
  const dir = opts.dir ?? mkdtempSync(join(tmpdir(), "tj-wait-"))
  const registry = opts.registry ?? createToolJobRegistry({ dir })
  const reports: ToolJob[] = []
  registry.onSettle(j => reports.push(j))
  const caller = opts.caller ?? "sess_a"
  const mode = opts.mode ?? { mode: "always" }
  const adapterTools = opts.adapterTools ?? ["wait_tool", "consume_tool", "deaf_tool"]
  const config: Record<string, DetachSetting> = {}
  for (const t of ["wait_tool", "consume_tool", "deaf_tool", "plain_tool"]) config[`agentproto/${t}`] = mode
  config["agentproto/tool_job_get"] = { mode: "always" }
  const server = withToolDetach(raw, {
    callerSessionId: caller,
    registry,
    resolve: resolveDetach,
    injectsArgument: t => t.endsWith("_tool"),
    settings: () => ({ config }),
    waitAdapterOf: tool => (opts.adapter && adapterTools.includes(tool) ? opts.adapter : undefined),
  })
  const signals: Harness["signals"] = {}
  const handlerEnded: Harness["handlerEnded"] = {}
  const waiters = new Map<string, (v: string) => void>()
  const started = deferred<void>()
  const track = (name: string, extra: { signal: AbortSignal }): void => {
    signals[name] = extra.signal
    handlerEnded[name] = false
    started.resolve()
  }
  // Honours its signal: a release with nothing to return throws the reason.
  server.tool("wait_tool", "waits", { x: z.string().optional() }, async (_args, extra) => {
    track("wait_tool", extra)
    try {
      return await new Promise<ReturnType<typeof text>>((resolve, reject) => {
        waiters.set("wait_tool", v => resolve(text(v)))
        extra.signal.addEventListener("abort", () => reject(extra.signal.reason), { once: true })
      })
    } finally {
      handlerEnded.wait_tool = true
    }
  })
  // Its event wins the race with the release: it returns a value instead of throwing.
  server.tool("consume_tool", "consumes", { x: z.string().optional() }, async (_args, extra) => {
    track("consume_tool", extra)
    return await new Promise<ReturnType<typeof text>>(resolve => {
      waiters.set("consume_tool", v => resolve(text(v)))
      extra.signal.addEventListener("abort", () => resolve(text("consumed")), { once: true })
    })
  })
  // Ignores its signal entirely.
  server.tool("deaf_tool", "deaf", { x: z.string().optional() }, async (_args, extra) => {
    track("deaf_tool", extra)
    return await new Promise<ReturnType<typeof text>>((resolve, reject) => {
      waiters.set("deaf_tool", v => (v === "boom" ? reject(new Error("late boom")) : resolve(text(v))))
    })
  })
  // No adapter, ever.
  server.tool("plain_tool", "plain", { x: z.string().optional() }, async (_args, extra) => {
    track("plain_tool", extra)
    return await new Promise<ReturnType<typeof text>>(resolve => {
      waiters.set("plain_tool", v => resolve(text(v)))
    })
  })
  server.tool("quick_tool", "quick", {}, async () => text("quick"))
  registerToolJobTools(server, { registry, callerSessionId: caller, stopWaitMs: 50 })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await raw.connect(b)
  const client = new Client({ name: "c", version: "0" })
  await client.connect(a)
  return { client, registry, reports, dir, signals, handlerEnded, fire: (tool, v) => waiters.get(tool)?.(v), started }
}

const call = async (h: Harness, name: string, args: Record<string, unknown> = {}) =>
  parse(await h.client.callTool({ name, arguments: args }))

afterEach(() => {
  vi.useRealTimers()
})

describe("wait adapter registration", () => {
  it("replaces on re-registration and unregisters only its own registration", () => {
    const a = fakeAdapter().adapter
    const b = fakeAdapter().adapter
    const unA = registerWaitAdapter("reg_tool", a)
    expect(waitAdapterOf("reg_tool")).toBeDefined()
    const unB = registerWaitAdapter("reg_tool", b)
    unA() // A was replaced: it must not remove B
    expect(waitAdapterOf("reg_tool")).toBeDefined()
    unB()
    expect(waitAdapterOf("reg_tool")).toBeUndefined()
    unB() // idempotent
  })

  it("the same adapter object registered twice is two registrations", () => {
    const a = fakeAdapter().adapter
    const first = registerWaitAdapter("twice_tool", a)
    const second = registerWaitAdapter("twice_tool", a)
    first() // replaced by the second registration: must not remove it
    expect(waitAdapterOf("twice_tool")).toBeDefined()
    second()
    expect(waitAdapterOf("twice_tool")).toBeUndefined()
  })

  it("does not resolve inherited keys", () => {
    expect(waitAdapterOf("constructor")).toBeUndefined()
    expect(waitAdapterOf("__proto__")).toBeUndefined()
    expect(waitAdapterOf("toString")).toBeUndefined()
  })

  it("isWaitRelease is true only for an abort with a WaitReleasedError", () => {
    const released = new AbortController()
    released.abort(new WaitReleasedError())
    const other = new AbortController()
    other.abort(new Error("x"))
    expect(isWaitRelease(released.signal)).toBe(true)
    expect(isWaitRelease(other.signal)).toBe(false)
    expect(isWaitRelease(new AbortController().signal)).toBe(false)
    expect(isWaitRelease(undefined)).toBe(false)
  })
})

describe("withToolDetach with a wait adapter", () => {
  it("subscribes at the threshold with the args (no detach) and the caller, and releases the handler", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const f = fakeAdapter()
    const h = await harness({ adapter: f.adapter, mode: { mode: "auto", afterMs: 1000 }, caller: "sess_caller" })
    const pending = h.client.callTool({ name: "wait_tool", arguments: { x: "v", detach: "auto" } })
    await h.started.promise
    await vi.advanceTimersByTimeAsync(999)
    expect(f.subscribed).toHaveLength(0)
    expect(h.signals.wait_tool?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    const res = parse(await pending)
    expect(res).toMatchObject({ detached: true, tool: "wait_tool" })
    expect(f.subscribed).toHaveLength(1)
    expect(f.subscribed[0]!.args).toEqual({ x: "v" })
    expect(f.subscribed[0]!.job.callerSessionId).toBe("sess_caller")
    expect(f.subscribed[0]!.job.jobId).toBe(res.jobId)
    expect(isWaitRelease(h.signals.wait_tool)).toBe(true)
    // The release is not a failure: the job is still running.
    expect(h.registry.get(res.jobId)?.status).toBe("running")
    expect(h.reports).toHaveLength(0)
  })

  it("settle gives exactly one settle notification with the result, and unsubscribes once", async () => {
    const f = fakeAdapter()
    const h = await harness({ adapter: f.adapter })
    const res = await call(h, "wait_tool")
    expect(res.detached).toBe(true)
    const handle = f.subscribed[0]!.job
    handle.settle(text("the-event"))
    handle.settle(text("second"))
    handle.fail(new Error("too late"))
    await vi.waitFor(() => expect(f.unsubscribed).toEqual([res.jobId]))
    expect(h.reports).toHaveLength(1)
    expect(h.reports[0]).toMatchObject({ id: res.jobId, status: "done" })
    expect(h.registry.get(res.jobId)?.result).toEqual(text("the-event"))
    expect(f.unsubscribed).toHaveLength(1)
  })

  it("a genuine handler result racing the release wins and drops the subscription", async () => {
    const f = fakeAdapter()
    const h = await harness({ adapter: f.adapter })
    const res = await call(h, "consume_tool")
    await vi.waitFor(() => expect(h.reports).toHaveLength(1))
    expect(h.reports[0]).toMatchObject({ id: res.jobId, status: "done" })
    expect(h.registry.get(res.jobId)?.result).toEqual(text("consumed"))
    await vi.waitFor(() => expect(f.unsubscribed).toEqual([res.jobId]))
  })

  it("cancel unsubscribes once, answers stopped: true and leaves no hanging handler", async () => {
    const f = fakeAdapter()
    const h = await harness({ adapter: f.adapter })
    const res = await call(h, "wait_tool")
    const c = await call(h, "tool_job_cancel", { jobId: res.jobId })
    expect(c).toMatchObject({ cancelled: true, status: "cancelled", stopped: true })
    await vi.waitFor(() => expect(f.unsubscribed).toEqual([res.jobId]))
    expect(h.handlerEnded.wait_tool).toBe(true)
    expect(h.reports).toHaveLength(1)
    expect(h.reports[0]).toMatchObject({ status: "cancelled" })
  })

  it("session kill unsubscribes once, without a report", async () => {
    const f = fakeAdapter()
    const h = await harness({ adapter: f.adapter })
    const res = await call(h, "wait_tool")
    expect(h.registry.cancelAllForCaller("sess_a")).toBe(1)
    await vi.waitFor(() => expect(f.unsubscribed).toEqual([res.jobId]))
    expect(h.handlerEnded.wait_tool).toBe(true)
    expect(h.reports).toHaveLength(0)
    expect(f.subscribed[0]!.job.signal.aborted).toBe(true)
  })

  it("timeOut settles timed-out, unsubscribes once and reports the reason", async () => {
    const f = fakeAdapter()
    const h = await harness({ adapter: f.adapter })
    const res = await call(h, "wait_tool")
    f.subscribed[0]!.job.timeOut("nothing arrived")
    await vi.waitFor(() => expect(f.unsubscribed).toEqual([res.jobId]))
    await vi.waitFor(() => expect(h.reports).toHaveLength(1))
    expect(h.reports[0]).toMatchObject({ status: "timed-out", failureReason: "timed-out" })
    expect(h.handlerEnded.wait_tool).toBe(true)
  })

  it("fail settles the job failed", async () => {
    const f = fakeAdapter()
    const h = await harness({ adapter: f.adapter })
    const res = await call(h, "wait_tool")
    f.subscribed[0]!.job.fail(new Error("adapter broke"))
    await vi.waitFor(() => expect(h.reports).toHaveLength(1))
    expect(h.reports[0]).toMatchObject({ id: res.jobId, status: "failed" })
    await vi.waitFor(() => expect(f.unsubscribed).toEqual([res.jobId]))
  })

  it.each([
    ["rejects", { failWith: new Error("no subscription") }],
    ["throws", { throwSync: new Error("no subscription") }],
  ])("a subscribe that %s settles the job failed, reports it and still unsubscribes", async (_n, failure) => {
    const f = fakeAdapter(failure)
    const h = await harness({ adapter: f.adapter })
    const res = await call(h, "wait_tool")
    expect(res.detached).toBe(true)
    await vi.waitFor(() => expect(h.reports).toHaveLength(1))
    expect(h.reports[0]).toMatchObject({ id: res.jobId, status: "failed" })
    expect(String(h.reports[0]!.error)).toContain("no subscription")
    await vi.waitFor(() => expect(f.unsubscribed).toEqual([res.jobId]))
  })

  it("the handle is first-call-wins across settle, fail and timeOut", async () => {
    const cases: Array<[string, (job: ToolJobHandle) => void, string]> = [
      ["settle then timeOut", j => (j.settle(text("r")), j.timeOut("late")), "done"],
      ["fail then timeOut", j => (j.fail(new Error("f")), j.timeOut("late")), "failed"],
      ["timeOut then settle", j => (j.timeOut("t"), j.settle(text("r"))), "timed-out"],
      ["timeOut then fail", j => (j.timeOut("t"), j.fail(new Error("f"))), "timed-out"],
      ["settle then fail", j => (j.settle(text("r")), j.fail(new Error("f"))), "done"],
    ]
    for (const [, act, status] of cases) {
      const f = fakeAdapter()
      const h = await harness({ adapter: f.adapter })
      const res = await call(h, "wait_tool")
      act(f.subscribed[0]!.job)
      await vi.waitFor(() => expect(f.unsubscribed).toEqual([res.jobId]))
      await vi.waitFor(() => expect(h.reports).toHaveLength(1))
      await new Promise(r => setImmediate(r))
      expect(h.reports).toHaveLength(1)
      expect(h.reports[0]).toMatchObject({ status })
    }
  })

  it("a handle call wins over a late handler result, and an earlier handler result wins over a later handle call", async () => {
    const f = fakeAdapter()
    const h = await harness({ adapter: f.adapter })
    await call(h, "deaf_tool")
    f.subscribed[0]!.job.timeOut("t")
    h.fire("deaf_tool", "late")
    await vi.waitFor(() => expect(h.reports).toHaveLength(1))
    expect(h.reports[0]).toMatchObject({ status: "timed-out" })

    const g = fakeAdapter()
    const h2 = await harness({ adapter: g.adapter })
    const res2 = await call(h2, "deaf_tool")
    h2.fire("deaf_tool", "genuine")
    await new Promise(r => setImmediate(r))
    g.subscribed[0]!.job.timeOut("too late")
    await vi.waitFor(() => expect(h2.reports).toHaveLength(1))
    expect(h2.reports[0]).toMatchObject({ status: "done" })
    expect(h2.registry.get(res2.jobId)?.result).toEqual(text("genuine"))
  })

  it("a subscribe that never settles does not hold back unsubscribe on cancel", async () => {
    const unsubscribed: string[] = []
    const adapter: WaitDetachAdapter = {
      subscribe: () => new Promise<void>(() => {}),
      unsubscribe: job => (unsubscribed.push(job.jobId), Promise.resolve()),
    }
    const h = await harness({ adapter })
    const res = await call(h, "wait_tool")
    const c = await call(h, "tool_job_cancel", { jobId: res.jobId })
    expect(c).toMatchObject({ cancelled: true })
    await vi.waitFor(() => expect(unsubscribed).toEqual([res.jobId]))
  })

  it("a synchronous throw of unsubscribe is contained", async () => {
    const adapter: WaitDetachAdapter = {
      subscribe: () => Promise.resolve(),
      unsubscribe: () => {
        throw new Error("boom")
      },
    }
    const h = await harness({ adapter })
    const res = await call(h, "wait_tool")
    await call(h, "tool_job_cancel", { jobId: res.jobId })
    await vi.waitFor(() => expect(h.reports).toHaveLength(1))
  })

  it("settle called inside subscribe unsubscribes after the synchronous part of subscribe returned", async () => {
    const order: string[] = []
    const adapter: WaitDetachAdapter = {
      subscribe(_args, job) {
        job.settle(text("immediate"))
        order.push("subscribe-returned")
        return Promise.resolve()
      },
      unsubscribe() {
        order.push("unsubscribe")
        return Promise.resolve()
      },
    }
    const h = await harness({ adapter })
    const res = await call(h, "wait_tool")
    await vi.waitFor(() => expect(order).toEqual(["subscribe-returned", "unsubscribe"]))
    expect(h.registry.get(res.jobId)?.result).toEqual(text("immediate"))
  })

  it("a value returned by a signal-ignoring handler before the adapter settles is a genuine result", async () => {
    const f = fakeAdapter()
    const h = await harness({ adapter: f.adapter })
    const res = await call(h, "deaf_tool")
    h.fire("deaf_tool", "handler-first")
    await vi.waitFor(() => expect(h.reports).toHaveLength(1))
    expect(h.reports[0]).toMatchObject({ status: "done" })
    expect(h.registry.get(res.jobId)?.result).toEqual(text("handler-first"))
    f.subscribed[0]!.job.settle(text("adapter-second"))
    await new Promise(r => setImmediate(r))
    expect(h.registry.get(res.jobId)?.result).toEqual(text("handler-first"))
    expect(f.unsubscribed).toEqual([res.jobId])
  })

  it("a converted wait still answers stopped: true on cancel after more than 10 minutes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const f = fakeAdapter()
    const h = await harness({ adapter: f.adapter })
    const res = await call(h, "wait_tool")
    await vi.advanceTimersByTimeAsync(11 * 60_000)
    const c = await call(h, "tool_job_cancel", { jobId: res.jobId })
    expect(c).toMatchObject({ cancelled: true, stopped: true })
  })

  it("the handler entry of a signal-ignoring wait is removed 10 minutes after the JOB ended", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const f = fakeAdapter()
    const h = await harness({ adapter: f.adapter })
    const res = await call(h, "deaf_tool")
    f.subscribed[0]!.job.settle(text("from-adapter"))
    await vi.advanceTimersByTimeAsync(0)
    // The job just ended, the handler still runs: the entry stays until 10 minutes have passed.
    await vi.advanceTimersByTimeAsync(9 * 60_000)
    const still = handlerStopped(res.jobId, 1)
    await vi.advanceTimersByTimeAsync(1)
    expect(await still).toBe(false)
    await vi.advanceTimersByTimeAsync(60_000 + 1)
    expect(await handlerStopped(res.jobId, 0)).toBeUndefined()
  })

  it("a handler that ignores its signal blocks nothing and its late return is ignored", async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (e: unknown): void => void unhandled.push(e)
    process.on("unhandledRejection", onUnhandled)
    try {
      const f = fakeAdapter()
      const h = await harness({ adapter: f.adapter })
      const res = await call(h, "deaf_tool")
      expect(res.detached).toBe(true)
      f.subscribed[0]!.job.settle(text("from-adapter"))
      await vi.waitFor(() => expect(h.reports).toHaveLength(1))
      h.fire("deaf_tool", "late")
      await new Promise(r => setImmediate(r))
      expect(h.registry.get(res.jobId)?.result).toEqual(text("from-adapter"))
      expect(h.reports).toHaveLength(1)
      // A late rejection too.
      const g = fakeAdapter()
      const h2 = await harness({ adapter: g.adapter })
      await call(h2, "deaf_tool")
      g.subscribed[0]!.job.settle(text("ok"))
      await vi.waitFor(() => expect(h2.reports).toHaveLength(1))
      h2.fire("deaf_tool", "boom")
      await new Promise(r => setImmediate(r))
      expect(h2.reports).toHaveLength(1)
      expect(h2.reports[0]).toMatchObject({ status: "done" })
      expect(unhandled).toEqual([])
    } finally {
      process.off("unhandledRejection", onUnhandled)
    }
  })

  it("a handler that ignores its signal is reported as not stopped on cancel", async () => {
    const f = fakeAdapter()
    const h = await harness({ adapter: f.adapter })
    const res = await call(h, "deaf_tool")
    const c = await call(h, "tool_job_cancel", { jobId: res.jobId })
    expect(c).toMatchObject({ cancelled: true, stopped: false })
    await vi.waitFor(() => expect(f.unsubscribed).toEqual([res.jobId]))
  })

  it("a call that returns before the threshold never touches the adapter and leaves no file", async () => {
    const f = fakeAdapter()
    const h = await harness({ adapter: f.adapter, adapterTools: ["quick_tool"], mode: { mode: "auto", afterMs: 5000 } })
    const out = await h.client.callTool({ name: "quick_tool", arguments: {} })
    expect(out).toEqual(text("quick"))
    expect(f.subscribed).toHaveLength(0)
    expect(f.unsubscribed).toHaveLength(0)
    expect(readdirSync(h.dir)).toEqual([])
  })

  it("at the job cap the call stays synchronous and never subscribes", async () => {
    const f = fakeAdapter()
    const h = await harness({ adapter: f.adapter })
    for (let i = 0; i < 16; i++) {
      const { job } = h.registry.start({ callerSessionId: "sess_a", tool: "filler", targetId: "agentproto/filler", run: () => new Promise(() => {}) })
      await h.registry.markDetached(job.id)
    }
    const pending = h.client.callTool({ name: "wait_tool", arguments: {} })
    await h.started.promise
    expect(f.subscribed).toHaveLength(0)
    expect(h.signals.wait_tool?.aborted).toBe(false)
    h.fire("wait_tool", "sync-result")
    const out = (await pending) as { content: Array<{ text: string }> }
    expect(out.content[0]!.text).toBe("sync-result")
    expect(f.subscribed).toHaveLength(0)
  })

  it("two callers of the same tool each get their own handle", async () => {
    const f = fakeAdapter()
    const dir = mkdtempSync(join(tmpdir(), "tj-wait-shared-"))
    const registry = createToolJobRegistry({ dir })
    const a = await harness({ adapter: f.adapter, caller: "sess_one", registry, dir })
    const b = await harness({ adapter: f.adapter, caller: "sess_two", registry, dir })
    const ra = await call(a, "wait_tool")
    const rb = await call(b, "wait_tool")
    expect(f.subscribed).toHaveLength(2)
    const [ha, hb] = [f.subscribed[0]!.job, f.subscribed[1]!.job]
    expect(ha.callerSessionId).toBe("sess_one")
    expect(hb.callerSessionId).toBe("sess_two")
    expect(ha.jobId).toBe(ra.jobId)
    expect(hb.jobId).toBe(rb.jobId)
    expect(ha.jobId).not.toBe(hb.jobId)
    hb.settle(text("for-two"))
    await vi.waitFor(() => expect(registry.get(rb.jobId)?.status).toBe("done"))
    expect(registry.get(ra.jobId)?.status).toBe("running")
  })

  it("a tool with no adapter takes the unchanged path: its handler keeps running and settles the job", async () => {
    const f = fakeAdapter()
    const h = await harness({ adapter: f.adapter })
    const res = await call(h, "plain_tool")
    expect(res).toMatchObject({ detached: true, tool: "plain_tool" })
    expect(f.subscribed).toHaveLength(0)
    expect(h.signals.plain_tool?.aborted).toBe(false)
    h.fire("plain_tool", "plain-result")
    await vi.waitFor(() => expect(h.reports).toHaveLength(1))
    expect(h.registry.get(res.jobId)?.result).toEqual(text("plain-result"))
    expect(f.unsubscribed).toHaveLength(0)
  })
})

describe("canDetach", () => {
  const stayedSynchronous = async (mode: DetachSetting, canDetach: () => boolean): Promise<void> => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const f = fakeAdapter({ canDetach })
    const h = await harness({ adapter: f.adapter, mode })
    const pending = h.client.callTool({ name: "wait_tool", arguments: {} })
    await h.started.promise
    await vi.advanceTimersByTimeAsync(mode.afterMs ?? 0)
    await vi.advanceTimersByTimeAsync(10)
    // Not released, nothing subscribed, no job left.
    expect(h.signals.wait_tool?.aborted).toBe(false)
    expect(f.subscribed).toHaveLength(0)
    h.fire("wait_tool", "sync-result")
    const out = (await pending) as { content: Array<{ text: string }>; _meta?: unknown }
    expect(out.content[0]!.text).toBe("sync-result")
    // Answers exactly as without detach: no job-cap note.
    expect(JSON.stringify(out)).not.toContain("open tool jobs")
    expect(JSON.stringify(out)).not.toContain("detach")
    expect(h.registry.listByCaller("sess_a")).toEqual([])
    expect(readdirSync(h.dir)).toEqual([])
    expect(f.unsubscribed).toHaveLength(0)
  }

  it("false keeps an auto call synchronous: no release, no subscription, no job, no cap note", async () => {
    await stayedSynchronous({ mode: "auto", afterMs: 1000 }, () => false)
  })

  it("false also applies to mode always", async () => {
    await stayedSynchronous({ mode: "always" }, () => false)
  })

  it("a throw counts as false", async () => {
    await stayedSynchronous({ mode: "always" }, () => {
      throw new Error("boom")
    })
  })

  it("false keeps the request abort wired: a client abort stops the blocking handler", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const f = fakeAdapter({ canDetach: () => false })
    const h = await harness({ adapter: f.adapter, mode: { mode: "auto", afterMs: 1000 } })
    const ctl = new AbortController()
    const pending = h.client.callTool({ name: "wait_tool", arguments: {} }, undefined, { signal: ctl.signal })
    pending.catch(() => undefined)
    await h.started.promise
    await vi.advanceTimersByTimeAsync(1100)
    expect(h.signals.wait_tool?.aborted).toBe(false)
    ctl.abort()
    await vi.waitFor(() => expect(h.signals.wait_tool?.aborted).toBe(true))
    expect(f.subscribed).toHaveLength(0)
  })

  it("true converts as before, and is asked with the args and the caller", async () => {
    const seen: unknown[] = []
    const f = fakeAdapter({
      canDetach: (...a: unknown[]) => {
        seen.push(a)
        return true
      },
    })
    const h = await harness({ adapter: f.adapter, caller: "sess_c" })
    const res = await call(h, "wait_tool", { x: "v" })
    expect(res.detached).toBe(true)
    expect(f.subscribed).toHaveLength(1)
    expect(seen).toEqual([[{ x: "v" }, "sess_c"]])
  })

  it("is not asked for a call that returns before the threshold", async () => {
    const canDetach = vi.fn(() => true)
    const f = fakeAdapter({ canDetach })
    const h = await harness({ adapter: f.adapter, adapterTools: ["quick_tool"], mode: { mode: "auto", afterMs: 5000 } })
    await h.client.callTool({ name: "quick_tool", arguments: {} })
    expect(canDetach).not.toHaveBeenCalled()
  })
})
