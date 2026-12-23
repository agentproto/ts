/**
 * `inbox_wait` detach adapter (docs/design/tool-call-detach.md, section 5.1).
 * Real sessions registry and event bus; the job handle is a recording fake.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { z } from "zod"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createMcpServer } from "@agentproto/mcp-server"

import { registerAgentTools } from "../../agent-tools.js"
import { registerSessionTools } from "../../session-tools.js"
import { createSessionEventBus, type SessionEventBus } from "../../sessions/event-bus.js"
import { createSessionsRegistry, type AgentSessionLike, type SessionsRegistry } from "../../sessions/sessions.js"
import { WaitReleasedError, waitAdapterOf, type ToolJobHandle } from "../../tool-jobs/wait-adapters.js"
import { createInboxWaitAdapter, type InboxWaitArgs } from "../inbox-wait-adapter.js"
import { createSessionMessage, messageFrom, type MessageKind, type MessageUrgency } from "../session-message.js"

function controllable(sessionId: string): AgentSessionLike {
  const pending: Array<() => void> = []
  return {
    sessionId,
    pid: 1,
    async *send() {
      await new Promise<void>(r => pending.push(r))
      yield { kind: "turn-end", reason: "completed" }
    },
    async cancel() {},
    async close() {},
  }
}

interface FakeJob extends ToolJobHandle {
  settled: unknown[]
  timedOut: Array<string | undefined>
  failed: unknown[]
}

function fakeJob(callerSessionId: string, jobId = `job_${callerSessionId}`): FakeJob {
  const job: FakeJob = {
    jobId,
    callerSessionId,
    signal: new AbortController().signal,
    settled: [],
    timedOut: [],
    failed: [],
    settle: result => void job.settled.push(result),
    fail: error => void job.failed.push(error),
    timeOut: reason => void job.timedOut.push(reason),
  }
  return job
}

const reportOf = (result: unknown): { messages: Array<Record<string, unknown>>; pendingChildren: string[]; note: string } =>
  JSON.parse((result as { content: Array<{ text: string }> }).content[0]!.text)

type Handler = (input: Record<string, unknown>, extra: { signal?: AbortSignal }) => Promise<{ content: Array<{ text: string }> }>

describe("inbox_wait detach adapter", () => {
  let tmp: string
  let bus: SessionEventBus
  let registry: SessionsRegistry
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "inbox-wait-"))
    bus = createSessionEventBus()
    registry = createSessionsRegistry({ persist: false, transcriptDir: tmp, sessionEvents: bus })
  })
  afterEach(() => {
    vi.useRealTimers()
    registry.shutdown()
    rmSync(tmp, { recursive: true, force: true })
  })

  const spawn = (label: string, parentSessionId?: string) =>
    registry.spawnAgent({
      workspaceSlug: "w",
      cwd: "/tmp",
      agentSession: controllable(`acp-${label}`),
      adapterSlug: "mock",
      label,
      ...(parentSessionId ? { parentSessionId, depth: 1 } : {}),
    })
  const send = (
    to: string,
    from: ReturnType<typeof spawn>,
    over: { kind?: MessageKind; urgency?: MessageUrgency; correlationId?: string; text?: string } = {},
  ) => {
    const msg = createSessionMessage({
      to,
      from: messageFrom(from, "child"),
      text: over.text ?? "hello",
      ...(over.kind ? { kind: over.kind } : {}),
      ...(over.urgency ? { urgency: over.urgency } : {}),
      ...(over.correlationId ? { correlationId: over.correlationId } : {}),
    })
    return { msg, sent: registry.sendMessage(msg) }
  }
  const busyParent = async () => {
    const parent = spawn("parent")
    await registry.enqueuePrompt(parent.id, "supervise", {})
    return parent
  }
  const arm = async (callerId: string, args: InboxWaitArgs = {}) => {
    const adapter = createInboxWaitAdapter({ registry, sessionEvents: bus })
    const job = fakeJob(callerId)
    await adapter.subscribe(args, job)
    return { adapter, job }
  }

  it("ignores a non-matching message, settles once on the first matching one, and names it without consuming it", async () => {
    const parent = await busyParent()
    const kid = spawn("a", parent.id)
    const { job } = await arm(parent.id, { kind: ["done"] })
    await send(parent.id, kid, { kind: "report" }).sent
    expect(job.settled).toHaveLength(0)
    const first = send(parent.id, kid, { kind: "done", correlationId: "c1", text: "all   done\nnow" })
    await first.sent
    await send(parent.id, kid, { kind: "done" }).sent
    expect(job.settled).toHaveLength(1)
    const report = reportOf(job.settled[0])
    expect(report.messages).toEqual([
      { id: first.msg.id, from: expect.objectContaining({ sessionId: kid.id }), kind: "done", correlationId: "c1", excerpt: "all done now" },
    ])
    expect(report.note).toContain("delivered separately")
    // Not consumed: the message is still queued or parked for its own path.
    const d = registry.get(parent.id)!
    expect((d.promptQueue ?? []).length + (d.inbox ?? []).length).toBeGreaterThan(0)
  })

  it("filters by children, by sender list and by correlation id", async () => {
    const parent = await busyParent()
    const kid = spawn("a", parent.id)
    const other = spawn("b")
    const byChildren = await arm(parent.id, { from: "children" })
    const byId = await arm(parent.id, { from: [other.id] })
    const byCorr = await arm(parent.id, { correlationId: "thread-9" })
    await send(parent.id, kid, { correlationId: "thread-1" }).sent
    expect(byChildren.job.settled).toHaveLength(1)
    expect(byId.job.settled).toHaveLength(0)
    expect(byCorr.job.settled).toHaveLength(0)
    await send(parent.id, other, { correlationId: "thread-9" }).sent
    expect(byId.job.settled).toHaveLength(1)
    expect(byCorr.job.settled).toHaveLength(1)
  })

  it("fyi never settles a detached wait, whatever the filter", async () => {
    const parent = await busyParent()
    const kid = spawn("a", parent.id)
    const any = await arm(parent.id, {})
    const exact = await arm(parent.id, { from: [kid.id], kind: ["report"] })
    await send(parent.id, kid, { urgency: "fyi" }).sent
    expect(any.job.settled).toHaveLength(0)
    expect(exact.job.settled).toHaveLength(0)
    await send(parent.id, kid, { urgency: "next-turn" }).sent
    expect(any.job.settled).toHaveLength(1)
  })

  it("two sessions waiting with different filters do not settle each other's job", async () => {
    const p1 = await busyParent()
    const p2 = spawn("parent2")
    await registry.enqueuePrompt(p2.id, "supervise", {})
    const k1 = spawn("a", p1.id)
    const k2 = spawn("b", p2.id)
    const w1 = await arm(p1.id, { from: "children" })
    const w2 = await arm(p2.id, { kind: ["blocker"] })
    await send(p1.id, k1, { kind: "done" }).sent
    expect(w1.job.settled).toHaveLength(1)
    expect(w2.job.settled).toHaveLength(0)
    await send(p2.id, k2, { kind: "report" }).sent
    expect(w2.job.settled).toHaveLength(0)
  })

  it("stops listening after unsubscribe", async () => {
    const parent = await busyParent()
    const kid = spawn("a", parent.id)
    const { adapter, job } = await arm(parent.id)
    await adapter.unsubscribe(job)
    await adapter.unsubscribe(job)
    await send(parent.id, kid).sent
    expect(job.settled).toHaveLength(0)
  })

  it("wakeAfterMs: times out listing the pending children, or saying there are none", async () => {
    vi.useFakeTimers()
    const parent = spawn("parent")
    const kid = spawn("a", parent.id)
    await registry.enqueuePrompt(kid.id, "work", {})
    expect(registry.get(kid.id)?.busy).toBe(true)
    const withKid = await arm(parent.id, { wakeAfterMs: 5_000 })
    vi.advanceTimersByTime(4_999)
    expect(withKid.job.timedOut).toHaveLength(0)
    vi.advanceTimersByTime(1)
    expect(withKid.job.timedOut).toHaveLength(1)
    expect(withKid.job.timedOut[0]).toContain(kid.id)

    const lonely = spawn("loner")
    const none = await arm(lonely.id, { wakeAfterMs: 1_000 })
    vi.advanceTimersByTime(1_000)
    expect(none.job.timedOut[0]).toContain("No child is still working")
  })

  it("wakeAfterMs: the timer is cleared by unsubscribe and after a settle", async () => {
    vi.useFakeTimers()
    const parent = spawn("parent")
    await registry.enqueuePrompt(parent.id, "supervise", {})
    const kid = spawn("a", parent.id)
    const cancelled = await arm(parent.id, { wakeAfterMs: 2_000 })
    await cancelled.adapter.unsubscribe(cancelled.job)
    const woken = await arm(parent.id, { wakeAfterMs: 2_000 })
    await send(parent.id, kid, { kind: "done" }).sent
    expect(woken.job.settled).toHaveLength(1)
    await woken.adapter.unsubscribe(woken.job)
    vi.advanceTimersByTime(10_000)
    expect(cancelled.job.timedOut).toHaveLength(0)
    expect(woken.job.timedOut).toHaveLength(0)
  })
})

describe("inbox_wait handler: release and synchronous answers", () => {
  let tmp: string
  let bus: SessionEventBus
  let registry: SessionsRegistry
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "inbox-wait-h-"))
    bus = createSessionEventBus()
    registry = createSessionsRegistry({ persist: false, transcriptDir: tmp, sessionEvents: bus })
  })
  afterEach(() => {
    vi.useRealTimers()
    registry.shutdown()
    rmSync(tmp, { recursive: true, force: true })
  })

  const spawn = (label: string, parentSessionId?: string) =>
    registry.spawnAgent({
      workspaceSlug: "w",
      cwd: "/tmp",
      agentSession: controllable(`acp-${label}`),
      adapterSlug: "mock",
      label,
      ...(parentSessionId ? { parentSessionId, depth: 1 } : {}),
    })

  /** The registered `inbox_wait` handler, called directly so the test controls `extra.signal`. */
  async function inboxWaitAs(callerSessionId: string): Promise<Handler> {
    const { server } = await createMcpServer({ specs: [], name: "main", version: "0" })
    let captured: Handler | undefined
    const original = server.tool.bind(server)
    Object.defineProperty(server, "tool", {
      value: (...args: unknown[]) => {
        if (args[0] === "inbox_wait") captured = args[args.length - 1] as Handler
        return Reflect.apply(original, server, args)
      },
    })
    registerAgentTools(server, { registry, callerSessionId, sessionEvents: bus })
    if (!captured) throw new Error("inbox_wait was not registered")
    return captured
  }
  const msgFrom = (to: string, from: ReturnType<typeof spawn>, text: string, kind: MessageKind = "report") =>
    createSessionMessage({ to, from: messageFrom(from, "child"), text, kind })

  it("a released wait throws the release reason and does not swallow the next message", async () => {
    const parent = spawn("parent")
    await registry.enqueuePrompt(parent.id, "supervise", {})
    const kid = spawn("a", parent.id)
    const handler = await inboxWaitAs(parent.id)
    const controller = new AbortController()
    const waiting = handler({ timeoutMs: 5000 }, { signal: controller.signal })
    expect(registry.get(parent.id)?.blockedOn).toBe("inbox")
    const reason = new WaitReleasedError()
    controller.abort(reason)
    await expect(waiting).rejects.toBe(reason)
    expect(registry.get(parent.id)?.blockedOn).toBeUndefined()
    const next = msgFrom(parent.id, kid, "later", "done")
    const result = await registry.sendMessage(next)
    // The waiter is gone: the message took the normal path (queued as a turn), not a dead waiter.
    expect(result.delivered?.via).not.toBe("wait")
    expect(result.queued).toBe(true)
    expect(registry.get(parent.id)?.promptQueue?.some(q => q.envelope?.id === next.id)).toBe(true)
  })

  it("a wait aborted for another reason (kill, cancel) returns without consuming", async () => {
    const parent = spawn("parent")
    await registry.enqueuePrompt(parent.id, "supervise", {})
    const kid = spawn("a", parent.id)
    const handler = await inboxWaitAs(parent.id)
    const controller = new AbortController()
    const waiting = handler({ timeoutMs: 5000 }, { signal: controller.signal })
    controller.abort(new Error("session killed"))
    expect(JSON.parse((await waiting).content[0]!.text)).toMatchObject({ messages: [], timedOut: false })
    const next = msgFrom(parent.id, kid, "later")
    expect((await registry.sendMessage(next)).delivered?.via).not.toBe("wait")
  })

  it("a message the waiter took at the instant of the release is returned, not lost", async () => {
    const parent = spawn("parent")
    await registry.enqueuePrompt(parent.id, "supervise", {})
    const kid = spawn("a", parent.id)
    const handler = await inboxWaitAs(parent.id)
    const controller = new AbortController()
    const waiting = handler({ timeoutMs: 5000 }, { signal: controller.signal })
    const msg = msgFrom(parent.id, kid, "caught")
    const sent = registry.sendMessage(msg)
    controller.abort(new WaitReleasedError())
    await sent
    const body = JSON.parse((await waiting).content[0]!.text) as { messages: Array<{ id: string }> }
    expect(body.messages.map(m => m.id)).toEqual([msg.id])
  })

  it("a wait that timed out at the same instant as the release has nothing to return: it throws", async () => {
    vi.useFakeTimers()
    const parent = spawn("parent")
    const handler = await inboxWaitAs(parent.id)
    const controller = new AbortController()
    const waiting = handler({ timeoutMs: 1000 }, { signal: controller.signal })
    vi.advanceTimersByTime(1000)
    const reason = new WaitReleasedError()
    controller.abort(reason)
    await expect(waiting).rejects.toBe(reason)
  })

  it("messages already in the inbox are returned synchronously, released or not", async () => {
    const parent = spawn("parent")
    const kid = spawn("a", parent.id)
    // fyi is parked in the inbox, which is exactly what a blocking wait takes at once.
    const parked = createSessionMessage({ to: parent.id, from: messageFrom(kid, "child"), text: "parked", urgency: "fyi" })
    await registry.sendMessage(parked)
    const handler = await inboxWaitAs(parent.id)
    const body = JSON.parse((await handler({}, {})).content[0]!.text) as { messages: Array<{ id: string }>; timedOut: boolean }
    expect(body.messages.map(m => m.id)).toEqual([parked.id])
    expect(body.timedOut).toBe(false)
  })

  it("wakeAfterMs has no effect on a call that answers synchronously", async () => {
    const parent = spawn("parent")
    const kid = spawn("a", parent.id)
    const parked = createSessionMessage({ to: parent.id, from: messageFrom(kid, "child"), text: "parked", urgency: "fyi" })
    await registry.sendMessage(parked)
    const handler = await inboxWaitAs(parent.id)
    const hit = JSON.parse((await handler({ wakeAfterMs: 1000 }, {})).content[0]!.text) as { messages: Array<{ id: string }>; timedOut: boolean }
    expect(hit.messages.map(m => m.id)).toEqual([parked.id])
    expect(hit.timedOut).toBe(false)

    // timeoutMs below the detach threshold: the blocking wait times out normally, wakeAfterMs never fires.
    vi.useFakeTimers()
    const idle = spawn("idle")
    const idleHandler = await inboxWaitAs(idle.id)
    const waiting = idleHandler({ timeoutMs: 1000, wakeAfterMs: 1000 }, {})
    await vi.advanceTimersByTimeAsync(1000)
    const miss = JSON.parse((await waiting).content[0]!.text) as { messages: unknown[]; timedOut: boolean; note?: string }
    expect(miss.messages).toEqual([])
    expect(miss.timedOut).toBe(true)
    expect(JSON.stringify(miss)).not.toContain("no matching message after")
  })

  it("wakeAfterMs is bounded to 1000..86400000 ms", async () => {
    const { server } = await createMcpServer({ specs: [], name: "main", version: "0" })
    let shape: Record<string, z.ZodTypeAny> | undefined
    const original = server.tool.bind(server)
    Object.defineProperty(server, "tool", {
      value: (...args: unknown[]) => {
        if (args[0] === "inbox_wait") shape = args[args.length - 2] as Record<string, z.ZodTypeAny>
        return Reflect.apply(original, server, args)
      },
    })
    const parent = spawn("parent")
    registerAgentTools(server, { registry, callerSessionId: parent.id, sessionEvents: bus })
    if (!shape) throw new Error("inbox_wait was not registered")
    const accepts = (wakeAfterMs: number) => z.object(shape!).safeParse({ wakeAfterMs }).success
    expect([999, 1000, 86_400_000, 86_400_001].map(accepts)).toEqual([false, true, true, false])
  })
})

describe("inbox_wait adapter registration", () => {
  let tmp: string
  let bus: SessionEventBus
  let registry: SessionsRegistry
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "inbox-wait-r-"))
    bus = createSessionEventBus()
    registry = createSessionsRegistry({ persist: false, transcriptDir: tmp, sessionEvents: bus })
  })
  afterEach(() => {
    registry.shutdown()
    rmSync(tmp, { recursive: true, force: true })
  })

  const mount = async (sessionEvents?: SessionEventBus) => {
    const { server } = await createMcpServer({ specs: [], name: "main", version: "0" })
    registerSessionTools(server, { registry, workspace: tmp, ...(sessionEvents ? { sessionEvents } : {}) })
  }

  it("the real session-tools registration with the bus registers the inbox_wait adapter", async () => {
    await mount(bus)
    expect(waitAdapterOf("inbox_wait")).toBeDefined()
  })

  it("a registration without the bus does not replace or remove the adapter of the main mount", async () => {
    await mount(bus)
    const before = waitAdapterOf("inbox_wait")
    // Same tool surface mounted without the bus (the orchestrator sub-gateway).
    await mount()
    await mount()
    expect(waitAdapterOf("inbox_wait")).toBeDefined()
    const parent = registry.spawnAgent({ workspaceSlug: "w", cwd: "/tmp", agentSession: controllable("acp-x"), adapterSlug: "mock" })
    const job = fakeJob(parent.id)
    await waitAdapterOf("inbox_wait")!.subscribe({}, job)
    await registry.enqueuePrompt(parent.id, "busy", {})
    const kid = registry.spawnAgent({ workspaceSlug: "w", cwd: "/tmp", agentSession: controllable("acp-k"), adapterSlug: "mock", parentSessionId: parent.id, depth: 1 })
    await registry.sendMessage(createSessionMessage({ to: parent.id, from: messageFrom(kid, "child"), text: "x", kind: "done" }))
    expect(job.settled).toHaveLength(1)
    expect(before).toBeDefined()
  })
})
