/**
 * A restart that mints a new row must carry the open tool jobs of the old row (docs/design/tool-call-detach.md,
 * 2.5, 4 and 5). Real sessions registry, real event bus, real module-scope tool-job registry, `startToolJobs`
 * (report batcher, delivery port, kill hook) and the real wait adapters; only the agent processes are scripted.
 *
 * The restart is the one `restartAgentSessionOnce` performs: the successor row is spawned with
 * `resumedFrom` (which stamps `continuedTo` on the old row), then `registry.kill(prev, "SIGTERM", "restarted")`.
 *
 * Before the hand-over existed, the kill hook cancelled every open job of the old id and dropped its batched
 * reports, silently. The hand-over runs on the registry's `continued` retirement event, which `spawnAgent` raises
 * synchronously when the successor is adopted, before any kill.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"

import { createApprovalsEngine, type ApprovalsEngine } from "../../approvals/engine.js"
import { UI_CARD_CHANNEL, WEB_CLICK_CHANNEL } from "../../approvals/registry.js"
import { wireApprovalWake } from "../../approvals/wake.js"
import { createApprovalWaitAdapter } from "../../approvals/wait-adapter.js"
import { createInboxWaitAdapter } from "../../messaging/inbox-wait-adapter.js"
import { createSessionMessage } from "../../messaging/session-message.js"
import { createSessionFollowStore } from "../../orchestration/session-follow-store.js"
import { wireSessionFollow } from "../../orchestration/session-follow.js"
import { createSessionMonitorAdapter } from "../../orchestration/session-monitor-adapter.js"
import { wireRetirementCleanup } from "../../automation/retirement-cleanup.js"
import { createSessionEventBus } from "../../sessions/event-bus.js"
import { createSessionsRegistry, type AgentSessionLike } from "../../sessions/sessions.js"
import { resolveDetach } from "../detach-config.js"
import { startToolJobs } from "../install.js"
import { toolJobRegistry } from "../registry.js"
import { registerToolJobTools } from "../tools.js"
import { registerWaitAdapter, waitAdapterOf } from "../wait-adapters.js"
import { withToolDetach } from "../with-tool-detach.js"
import { until } from "./wait-until.js"

const parse = (r: unknown): Record<string, unknown> =>
  JSON.parse((r as { content: Array<{ text: string }> }).content[0]!.text) as Record<string, unknown>
const text = (s: string) => ({ content: [{ type: "text" as const, text: s }] })

function scriptedAgent(sessionId: string) {
  const messages: string[] = []
  let resolveTurn: (() => void) | null = null
  const session: AgentSessionLike = {
    sessionId,
    pid: process.pid,
    async *send(message) {
      messages.push(typeof message === "string" ? message : JSON.stringify(message))
      await new Promise<void>(resolve => {
        resolveTurn = resolve
      })
      yield { kind: "turn-end", reason: "completed" }
    },
    async cancel() {},
    async close() {},
  }
  return {
    session,
    /** Every prompt the agent received. */
    messages,
    /** The tool-job reports among them. */
    reports: () => messages.filter(m => m.includes("[tool job")),
    finishTurn: () => {
      const r = resolveTurn
      resolveTurn = null
      r?.()
    },
  }
}

describe("a restart that mints a new row keeps the open tool jobs", { timeout: 30_000 }, () => {
  let tmp: string
  let jobsDir: string

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "restart-handover-"))
    jobsDir = join(tmp, "jobs")
    toolJobRegistry.setDir(jobsDir)
  })
  afterEach(async () => {
    // A cancel or a move queues a record write: let it land before the directory goes.
    await toolJobRegistry.idle()
    rmSync(tmp, { recursive: true, force: true })
  })

  async function setup() {
    const bus = createSessionEventBus()
    const sessions = createSessionsRegistry({ persist: false, transcriptDir: tmp, sessionEvents: bus })
    const followStore = createSessionFollowStore({ persist: false })
    const follow = wireSessionFollow({
      registry: sessions,
      sessionEvents: bus,
      store: followStore,
      parkedPath: join(tmp, "parked.jsonl"),
      prSentPath: join(tmp, "pr-sent.jsonl"),
      ledgerPath: join(tmp, "ledger.jsonl"),
      log: () => {},
    })
    const offRetire = wireRetirementCleanup({
      registry: sessions,
      followStore,
      sentinelStore: { list: () => [] } as never,
      cancelSentinel: async () => undefined,
      log: () => {},
    })
    // The daemon's boot wiring: delivery port, batcher, kill hook, drop hook.
    startToolJobs(sessions, bus)

    const spawn = (id: string, extra: Record<string, unknown> = {}) => {
      const agent = scriptedAgent(id)
      const desc = sessions.spawnAgent({ workspaceSlug: "default", cwd: "/tmp", agentSession: agent.session, adapterSlug: "claude-code", ...extra })
      return { agent, desc }
    }
    const prev = spawn("acp-prev")
    const other = spawn("acp-other")

    // Approvals: a real engine and the real wake wiring.
    const engine: ApprovalsEngine = createApprovalsEngine({ homeDir: join(tmp, "approvals"), sessionEvents: bus, channels: [UI_CARD_CHANNEL, WEB_CLICK_CHANNEL] })
    const offWake = wireApprovalWake({
      registry: sessions as never,
      sessionEvents: bus,
      getApproval: id => engine.get(id),
      getLateWake: id => engine.getLateWake(id),
    })

    // Registered the way the daemon does, so the wrapper reads them back through `waitAdapterOf`.
    const unregister = [
      registerWaitAdapter("inbox_wait", createInboxWaitAdapter({ registry: sessions, sessionEvents: bus })),
      registerWaitAdapter("approval_wait", createApprovalWaitAdapter(engine, r => text(JSON.stringify({ status: r?.status ?? "missing" })))),
      registerWaitAdapter("session_monitor", createSessionMonitorAdapter({ registry: sessions, followStore })),
    ]

    // One server for the caller (the old row): stub blocking tools behind the real wrapper.
    const raw = new McpServer({ name: "t", version: "0" })
    const config = Object.fromEntries(
      ["command_execute", "inbox_wait", "approval_wait", "session_monitor"].map(t => [`agentproto/${t}`, { mode: "always" as const }]),
    )
    const server = withToolDetach(raw, {
      callerSessionId: prev.desc.id,
      registry: toolJobRegistry,
      resolve: resolveDetach,
      injectsArgument: t => t === "command_execute" || waitAdapterOf(t) !== undefined,
      settings: () => ({ config }),
      waitAdapterOf,
    })
    for (const name of ["command_execute", "inbox_wait", "approval_wait", "session_monitor"]) {
      server.tool(name, name, { x: z.string().optional(), id: z.string().optional(), sessionIds: z.array(z.string()).optional(), event: z.string().optional() }, async (_a, extra) =>
        new Promise<ReturnType<typeof text>>((_resolve, reject) => {
          extra.signal.addEventListener("abort", () => reject(extra.signal.reason), { once: true })
        }),
      )
    }
    registerToolJobTools(server, { registry: toolJobRegistry, callerSessionId: prev.desc.id, stopWaitMs: 50 })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await raw.connect(b)
    const client = new Client({ name: "c", version: "0" })
    await client.connect(a)
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const r = await client.callTool({ name, arguments: args })
      if (!Array.isArray((r as { content?: unknown }).content)) throw new Error(`call ${name}: ${JSON.stringify(r)}`)
      return parse(r)
    }

    /** What `restartAgentSessionOnce` does to the old row: successor first, then the kill. */
    const restart = async (): Promise<ReturnType<typeof spawn>> => {
      const next = spawn("acp-next", { resumedFrom: prev.desc.id })
      expect(sessions.get(prev.desc.id)?.continuedTo).toBe(next.desc.id)
      sessions.kill(prev.desc.id, "SIGTERM", "restarted")
      await until(() => expect(sessions.get(prev.desc.id)?.status).toBe("killed"))
      return next
    }
    /** A sandbox restart: the successor is adopted, the old row is never killed. */
    const adoptWithoutKill = (): ReturnType<typeof spawn> => {
      const next = spawn("acp-next", { resumedFrom: prev.desc.id })
      expect(sessions.get(prev.desc.id)?.continuedTo).toBe(next.desc.id)
      return next
    }
    const record = (jobId: string): { callerSessionId: string; status: string } =>
      JSON.parse(readFileSync(join(jobsDir, `${jobId}.json`), "utf8")) as { callerSessionId: string; status: string }
    const dispose = (): void => {
      for (const off of unregister) off()
      offRetire()
      offWake()
      follow.dispose()
      engine.dispose()
      sessions.shutdown()
    }
    // Timers of the report window are fake for the whole test; promises and the event loop stay real.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    return { bus, sessions, followStore, follow, engine, prev, other, spawn, call, restart, adoptWithoutKill, record, dispose }
  }

  it("a plain job moves to the successor: open count, durable record, one report to the successor", async () => {
    const t = await setup()
    const detached = await t.call("command_execute", { x: "sleep" })
    const jobId = String(detached.jobId)
    expect(toolJobRegistry.openCount(t.prev.desc.id)).toBe(1)
    expect(t.record(jobId).callerSessionId).toBe(t.prev.desc.id)

    const next = await t.restart()

    expect(toolJobRegistry.get(jobId)?.status).toBe("running")
    expect(toolJobRegistry.openCount(t.prev.desc.id)).toBe(0)
    expect(toolJobRegistry.openCount(next.desc.id)).toBe(1)
    expect(toolJobRegistry.get(jobId)?.callerSessionId).toBe(next.desc.id)
    await until(() => expect(t.record(jobId).callerSessionId).toBe(next.desc.id))

    expect(toolJobRegistry.cancel(jobId, "done by test")).toBe(true)
    await vi.advanceTimersByTimeAsync(2_500)
    await vi.waitFor(() => expect(next.agent.reports()).toHaveLength(1), { timeout: 10_000, interval: 50 })
    expect(t.prev.agent.reports()).toHaveLength(0)
    t.dispose()
  })

  it("a report still in the batch when the old row is killed goes to the successor", async () => {
    const t = await setup()
    const detached = await t.call("command_execute", { x: "sleep" })
    const jobId = String(detached.jobId)
    // Settles into the 2 s batch window of the old caller...
    toolJobRegistry.cancel(jobId, "settled before the restart")
    const next = await t.restart()
    await vi.advanceTimersByTimeAsync(2_500)
    // ...and is dropped with the kill today: nobody is ever told.
    await vi.waitFor(() => expect(next.agent.reports()).toHaveLength(1), { timeout: 10_000, interval: 50 })
    t.dispose()
  })

  it("a job of another session is untouched by the restart (guard)", async () => {
    const t = await setup()
    const mine = await t.call("command_execute", { x: "sleep" })
    // A job of an unrelated caller, started on the shared registry.
    const run = toolJobRegistry.start({ callerSessionId: t.other.desc.id, tool: "command_execute", targetId: "agentproto/command_execute", run: () => new Promise(() => {}) })
    await toolJobRegistry.markDetached(run.job.id)
    await t.restart()
    expect(toolJobRegistry.get(run.job.id)?.status).toBe("running")
    expect(toolJobRegistry.openCount(t.other.desc.id)).toBe(1)
    expect(toolJobRegistry.get(String(mine.jobId))).toBeDefined()
    t.dispose()
  })

  it("a plain operator kill still cancels the open jobs silently (guard)", async () => {
    const t = await setup()
    const detached = await t.call("command_execute", { x: "sleep" })
    t.sessions.kill(t.prev.desc.id, "SIGTERM", "operator-stopped")
    await until(() => expect(toolJobRegistry.get(String(detached.jobId))?.status).toBe("cancelled"))
    expect(toolJobRegistry.openCount(t.prev.desc.id)).toBe(0)
    t.dispose()
  })

  it("inbox_wait: a message to the successor settles the job, exactly one prompt", async () => {
    const t = await setup()
    const detached = await t.call("inbox_wait", { x: "wait" })
    const jobId = String(detached.jobId)
    const next = await t.restart()
    expect(toolJobRegistry.get(jobId)?.status).toBe("running")

    await t.sessions.sendMessage(
      createSessionMessage({ to: next.desc.id, from: { relation: "system" }, text: "hello", kind: "notice", urgency: "next-turn" }),
      { source: "test", origin: "test" },
    )
    await vi.advanceTimersByTimeAsync(2_500)
    await until(() => expect(toolJobRegistry.get(jobId)?.status).toBe("done"))
    // The message started a turn on the successor: the report is queued behind it.
    next.agent.finishTurn()
    await vi.waitFor(() => expect(next.agent.reports()).toHaveLength(1), { timeout: 10_000, interval: 50 })
    t.dispose()
  })

  it("approval_wait: the approval's late wake target follows the session, one prompt to the successor", async () => {
    const t = await setup()
    const rec = t.engine.request({ kind: "send", title: "Send it", preview: {}, payload: { x: 1 } }, { sessionId: t.other.desc.id })
    const detached = await t.call("approval_wait", { id: rec.id })
    const jobId = String(detached.jobId)
    expect(t.engine.getLateWake(rec.id)).toEqual([{ sessionId: t.prev.desc.id, jobId }])
    const next = await t.restart()
    expect(toolJobRegistry.get(jobId)?.status).toBe("running")
    // The stored target must point at the successor, or the wake finds a dead row.
    expect(t.engine.getLateWake(rec.id)).toEqual([{ sessionId: next.desc.id, jobId }])

    await t.engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, { ipAddress: "1.2.3.4", userAgent: "test" })
    await vi.advanceTimersByTimeAsync(2_500)
    await vi.waitFor(() => expect(next.agent.reports()).toHaveLength(1), { timeout: 10_000, interval: 50 })
    // The older plain notice must not ride along: one prompt per job.
    await vi.waitFor(() => expect(next.agent.messages.length).toBe(1), { timeout: 10_000, interval: 50 })
    t.dispose()
  })

  it("session_monitor: the caller's restart keeps the job; the successor gets exactly one prompt", async () => {
    const t = await setup()
    const child = t.spawn("acp-child", { parentSessionId: t.prev.desc.id })
    await t.sessions.enqueuePrompt(child.desc.id, "work", {})
    await until(() => expect(t.sessions.get(child.desc.id)?.busy).toBe(true))
    const detached = await t.call("session_monitor", { sessionIds: [child.desc.id], event: "turn-end" })
    const jobId = String(detached.jobId)
    const next = await t.restart()
    expect(t.followStore.list()[0]?.follower).toBe(next.desc.id)
    // Today the job is cancelled by the kill hook although its follow moved to the successor.
    expect(toolJobRegistry.get(jobId)?.status).toBe("running")

    child.agent.finishTurn()
    await until(() => expect(toolJobRegistry.get(jobId)?.status).toBe("done"))
    await t.follow.flush()
    await vi.advanceTimersByTimeAsync(2_500)
    // Exactly one prompt for the job: the report (claimed) or the digest, never both.
    await vi.waitFor(() => expect(next.agent.messages.length).toBeGreaterThan(0), { timeout: 10_000, interval: 50 })
    expect(next.agent.messages).toHaveLength(1)
    t.dispose()
  })

  it("a sandbox restart (successor adopted, old row never killed): the job moves and the successor gets the one report", async () => {
    const t = await setup()
    const detached = await t.call("command_execute", { x: "sleep" })
    const jobId = String(detached.jobId)
    const next = t.adoptWithoutKill()
    expect(t.sessions.get(t.prev.desc.id)?.status).toBe("running")
    expect(toolJobRegistry.openCount(t.prev.desc.id)).toBe(0)
    expect(toolJobRegistry.openCount(next.desc.id)).toBe(1)
    await until(() => expect(t.record(jobId).callerSessionId).toBe(next.desc.id))

    toolJobRegistry.cancel(jobId, "done by test")
    await vi.advanceTimersByTimeAsync(2_500)
    await vi.waitFor(() => expect(next.agent.reports()).toHaveLength(1), { timeout: 10_000, interval: 50 })
    expect(t.prev.agent.reports()).toHaveLength(0)
    t.dispose()
  })

  it("registry level: a job whose request survives changes caller and detaches under the successor (a real restart closes the request, see with-tool-detach-handover.test.ts)", async () => {
    const t = await setup()
    const started = toolJobRegistry.start({ callerSessionId: t.prev.desc.id, tool: "command_execute", targetId: "agentproto/command_execute", run: () => new Promise(() => {}) })
    const next = t.adoptWithoutKill()
    expect(started.job.callerSessionId).toBe(next.desc.id)
    await toolJobRegistry.markDetached(started.job.id)
    expect(toolJobRegistry.openCount(t.prev.desc.id)).toBe(0)
    expect(toolJobRegistry.openCount(next.desc.id)).toBe(1)
    await until(() => expect(t.record(started.job.id).callerSessionId).toBe(next.desc.id))
    t.dispose()
  })

  it("an adoption through `markRetired(..., \"continued\")`, the call `continue-fresh` makes (not the real continue-fresh or migrate path), moves the jobs too", async () => {
    const t = await setup()
    const detached = await t.call("command_execute", { x: "sleep" })
    const next = t.spawn("acp-next", {})
    t.sessions.markRetired(t.prev.desc.id, { continuedTo: next.desc.id, cause: "continued" })
    expect(toolJobRegistry.openCount(next.desc.id)).toBe(1)
    expect(toolJobRegistry.get(String(detached.jobId))?.callerSessionId).toBe(next.desc.id)
    t.dispose()
  })

  it("a restart whose kill is not a restart (no successor) cancels as today (guard)", async () => {
    const t = await setup()
    const detached = await t.call("command_execute", { x: "sleep" })
    // `restarted` without a successor row: nothing to hand the job to.
    t.sessions.kill(t.prev.desc.id, "SIGTERM", "restarted")
    await until(() => expect(t.sessions.get(t.prev.desc.id)?.status).toBe("killed"))
    expect(toolJobRegistry.get(String(detached.jobId))?.status).toBe("cancelled")
    t.dispose()
  })
})

