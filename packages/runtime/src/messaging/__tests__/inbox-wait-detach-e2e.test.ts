/**
 * `inbox_wait` through the real detach wrapper (docs/design/tool-call-detach.md, sections 5.1 and 10):
 * `withToolDetach` + `resolveDetach`, a tool-job registry on a temp dir, the real tool registration,
 * the real sessions registry and event bus.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import { registerAgentTools } from "../../agent-tools.js"
import { createSessionEventBus, type SessionEventBus } from "../../sessions/event-bus.js"
import { createSessionsRegistry, type AgentSessionLike, type SessionsRegistry } from "../../sessions/sessions.js"
import { resolveDetach } from "../../tool-jobs/detach-config.js"
import { createToolJobRegistry } from "../../tool-jobs/registry.js"
import { registerToolJobTools } from "../../tool-jobs/tools.js"
import type { ToolJob } from "../../tool-jobs/types.js"
import { waitAdapterOf } from "../../tool-jobs/wait-adapters.js"
import { withToolDetach } from "../../tool-jobs/with-tool-detach.js"
import { createSessionMessage, messageFrom, type MessageKind, type MessageUrgency } from "../session-message.js"

function controllable(sessionId: string): { session: AgentSessionLike; finishTurn: () => void } {
  const pending: Array<() => void> = []
  return {
    finishTurn: () => pending.shift()?.(),
    session: {
      sessionId,
      pid: 1,
      async *send() {
        await new Promise<void>(r => pending.push(r))
        yield { kind: "turn-end", reason: "completed" }
      },
      async cancel() {},
      async close() {},
    },
  }
}

const parse = (r: unknown): any => JSON.parse((r as { content: Array<{ text: string }> }).content[0]!.text)

async function until(pred: () => boolean, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms
  while (!pred()) {
    if (Date.now() > deadline) throw new Error("condition not met in time")
    await new Promise(r => setTimeout(r, 5))
  }
}

describe("inbox_wait through withToolDetach", () => {
  let tmp: string
  let bus: SessionEventBus
  let sessions: SessionsRegistry
  let liveListeners: number
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "inbox-e2e-"))
    bus = createSessionEventBus()
    const on = bus.on.bind(bus)
    liveListeners = 0
    bus.on = (type, handler) => {
      const off = on(type, handler)
      if (type !== "session:message") return off
      liveListeners++
      let done = false
      return () => {
        if (!done) liveListeners--
        done = true
        off()
      }
    }
    sessions = createSessionsRegistry({ persist: false, transcriptDir: tmp, sessionEvents: bus })
  })
  afterEach(() => {
    vi.useRealTimers()
    sessions.shutdown()
    rmSync(tmp, { recursive: true, force: true })
  })

  const spawn = (label: string, parentSessionId?: string) => {
    const agent = controllable(`acp-${label}`)
    const d = sessions.spawnAgent({
      workspaceSlug: "w",
      cwd: "/tmp",
      agentSession: agent.session,
      adapterSlug: "mock",
      label,
      ...(parentSessionId ? { parentSessionId, depth: 1 } : {}),
    })
    return { d, agent }
  }

  async function mount(callerId: string) {
    const jobs = createToolJobRegistry({ dir: join(tmp, "jobs") })
    const settled: ToolJob[] = []
    jobs.onSettle(j => settled.push(j))
    const raw = new McpServer({ name: "t", version: "0" })
    const server = withToolDetach(raw, {
      callerSessionId: callerId,
      registry: jobs,
      resolve: resolveDetach,
      injectsArgument: t => t === "inbox_wait",
      settings: () => ({}),
      waitAdapterOf,
    })
    registerAgentTools(server, { registry: sessions, callerSessionId: callerId, sessionEvents: bus })
    registerToolJobTools(server, { registry: jobs, callerSessionId: callerId })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await raw.connect(b)
    const client = new Client({ name: "c", version: "0" })
    await client.connect(a)
    return {
      jobs,
      settled,
      call: async (name: string, args: Record<string, unknown>) => parse(await client.callTool({ name, arguments: args })),
    }
  }

  const msg = (to: string, from: ReturnType<typeof spawn>["d"], over: { kind?: MessageKind; urgency?: MessageUrgency; text?: string } = {}) =>
    createSessionMessage({
      to,
      from: messageFrom(from, "child"),
      text: over.text ?? "hello",
      ...(over.kind ? { kind: over.kind } : {}),
      ...(over.urgency ? { urgency: over.urgency } : {}),
    })

  const busyParent = async () => {
    const parent = spawn("parent")
    await sessions.enqueuePrompt(parent.d.id, "supervise", {})
    return parent
  }
  const detach = async (m: Awaited<ReturnType<typeof mount>>, args: Record<string, unknown> = {}) => {
    const res = await m.call("inbox_wait", { detach: "always", ...args })
    expect(res).toMatchObject({ detached: true, tool: "inbox_wait" })
    return res.jobId as string
  }

  it("a: detached then tool_job_cancel stops the work and the next message is not swallowed", async () => {
    const parent = await busyParent()
    const kid = spawn("a", parent.d.id)
    const m = await mount(parent.d.id)
    const jobId = await detach(m, { from: "children" })
    expect(liveListeners).toBe(1)
    expect(await m.call("tool_job_cancel", { jobId })).toMatchObject({ stopped: true })
    await until(() => liveListeners === 0)
    const next = msg(parent.d.id, kid.d, { kind: "done" })
    const result = await sessions.sendMessage(next)
    expect(result.delivered?.via).not.toBe("wait")
    expect(sessions.get(parent.d.id)?.promptQueue?.some(q => q.envelope?.id === next.id)).toBe(true)
    expect(sessions.get(parent.d.id)?.blockedOn).toBeUndefined()
    expect(m.settled.map(j => j.status)).toEqual(["cancelled"])
  })

  it("b: a session kill (cancelAllForCaller) frees the waiter, swallows nothing and sends no report", async () => {
    const parent = await busyParent()
    const kid = spawn("a", parent.d.id)
    const m = await mount(parent.d.id)
    await detach(m)
    expect(m.jobs.cancelAllForCaller(parent.d.id)).toBe(1)
    await until(() => liveListeners === 0)
    const next = msg(parent.d.id, kid.d, { kind: "done" })
    expect((await sessions.sendMessage(next)).delivered?.via).not.toBe("wait")
    expect(sessions.get(parent.d.id)?.promptQueue?.some(q => q.envelope?.id === next.id)).toBe(true)
    // The kill is silent: the job settled as cancelled and never as a done report.
    expect(m.settled.filter(j => j.status === "done")).toEqual([])
  })

  it("c: a matching message settles the job once, done, and the report names the message", async () => {
    const parent = await busyParent()
    const kid = spawn("a", parent.d.id)
    const m = await mount(parent.d.id)
    const jobId = await detach(m, { from: "children", kind: ["done"] })
    await sessions.sendMessage(msg(parent.d.id, kid.d, { kind: "report" }))
    expect(m.settled).toHaveLength(0)
    const first = msg(parent.d.id, kid.d, { kind: "done", text: "finished it" })
    // Not taken by a waiter: the message keeps its own delivery (queued behind the busy turn).
    expect((await sessions.sendMessage(first)).delivered?.via).not.toBe("wait")
    expect(sessions.get(parent.d.id)?.promptQueue?.some(q => q.envelope?.id === first.id)).toBe(true)
    await sessions.sendMessage(msg(parent.d.id, kid.d, { kind: "done" }))
    await until(() => m.settled.length > 0)
    expect(m.settled).toHaveLength(1)
    const job = await m.call("tool_job_get", { jobId })
    expect(job.status).toBe("done")
    expect(JSON.stringify(job.result)).toContain(first.id)
    expect(JSON.stringify(job.result)).toContain("finished it")
    await until(() => liveListeners === 0)
  })

  it("d: detach always with a matching message already in the inbox settles with that message and drops the subscription", async () => {
    const parent = await busyParent()
    const kid = spawn("a", parent.d.id)
    const parked = msg(parent.d.id, kid.d, { text: "parked", urgency: "fyi" })
    await sessions.sendMessage(parked)
    expect(sessions.listInbox(parent.d.id)?.map(x => x.id)).toEqual([parked.id])
    const m = await mount(parent.d.id)
    const jobId = await detach(m)
    await until(() => m.settled.length > 0)
    const job = await m.call("tool_job_get", { jobId })
    expect(job.status).toBe("done")
    expect(parse(job.result).messages.map((x: { id: string }) => x.id)).toEqual([parked.id])
    await until(() => liveListeners === 0)
  })

  it("e: wakeAfterMs settles the job timed-out and lists the children still working", async () => {
    const parent = spawn("parent")
    const kid = spawn("a", parent.d.id)
    await sessions.enqueuePrompt(kid.d.id, "work", {})
    const m = await mount(parent.d.id)
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const jobId = await detach(m, { wakeAfterMs: 5000 })
    vi.advanceTimersByTime(4999)
    expect(m.settled).toHaveLength(0)
    vi.advanceTimersByTime(1)
    vi.useRealTimers()
    await until(() => m.settled.length > 0)
    const job = await m.call("tool_job_get", { jobId })
    expect(job.status).toBe("timed-out")
    expect(JSON.stringify(job)).toContain(kid.d.id)
    await until(() => liveListeners === 0)
  })

  describe("an idle caller (the agent detached, then ended its turn)", () => {
    const idleParent = async () => {
      const parent = spawn("parent")
      await sessions.enqueuePrompt(parent.d.id, "supervise", {})
      parent.agent.finishTurn()
      await until(() => sessions.get(parent.d.id)?.busy === false)
      return parent
    }

    it("a next-turn message that starts a turn settles the job", async () => {
      const parent = await idleParent()
      const kid = spawn("a", parent.d.id)
      const m = await mount(parent.d.id)
      const jobId = await detach(m, { from: "children" })
      const next = msg(parent.d.id, kid.d, { kind: "done", urgency: "next-turn" })
      expect((await sessions.sendMessage(next)).delivered?.via).not.toBe("wait")
      await until(() => m.settled.length > 0)
      const job = await m.call("tool_job_get", { jobId })
      expect(job.status).toBe("done")
      expect(JSON.stringify(job.result)).toContain(next.id)
    })

    it("a blocker sent with steer settles the job", async () => {
      const parent = await idleParent()
      const kid = spawn("a", parent.d.id)
      const m = await mount(parent.d.id)
      const jobId = await detach(m, { kind: ["blocker"] })
      const next = msg(parent.d.id, kid.d, { kind: "blocker", urgency: "steer" })
      expect((await sessions.sendMessage(next)).delivered?.via).not.toBe("wait")
      await until(() => m.settled.length > 0)
      expect((await m.call("tool_job_get", { jobId })).status).toBe("done")
    })

    it("a steer into a busy turn settles the job", async () => {
      const parent = await busyParent()
      const kid = spawn("a", parent.d.id)
      const m = await mount(parent.d.id)
      const jobId = await detach(m)
      const next = msg(parent.d.id, kid.d, { kind: "question", urgency: "steer" })
      expect((await sessions.sendMessage(next)).delivered?.via).not.toBe("wait")
      await until(() => m.settled.length > 0)
      const job = await m.call("tool_job_get", { jobId })
      expect(job.status).toBe("done")
      expect(JSON.stringify(job.result)).toContain(next.id)
    })
  })

  it("a second blocking inbox_wait of the same caller takes the message; the open job still settles with its report", async () => {
    const parent = await busyParent()
    const kid = spawn("a", parent.d.id)
    const m = await mount(parent.d.id)
    const jobId = await detach(m)
    const blocking = m.call("inbox_wait", { detach: "never", timeoutMs: 5000 })
    await until(() => sessions.get(parent.d.id)?.blockedOn === "inbox")
    const next = msg(parent.d.id, kid.d, { kind: "done" })
    const sent = await sessions.sendMessage(next)
    // The live waiter gets the message, as before.
    expect(sent.delivered?.via).toBe("wait")
    expect((await blocking).messages.map((x: { id: string }) => x.id)).toEqual([next.id])
    // The open job cannot tell: the bus edge at arrival matches its filter, so it settles too. Its report
    // names a message the live waiter already returned: one report, no loss.
    await until(() => m.settled.length > 0)
    const job = await m.call("tool_job_get", { jobId })
    expect(job.status).toBe("done")
    expect(JSON.stringify(job.result)).toContain(next.id)
    expect(m.settled).toHaveLength(1)
  })
})
