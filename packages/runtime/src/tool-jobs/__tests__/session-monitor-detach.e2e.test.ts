/**
 * `session_monitor` detach, end to end: the real wrapper (`withToolDetach`, `resolveDetach`), a tool-job
 * registry on a temp dir, the real `session_monitor` registration, a real sessions registry, the real
 * event bus and the real follow engine. Only the agent sessions are scripted.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createSessionsRegistry, type AgentSessionLike } from "../../sessions/sessions.js"
import { createSessionEventBus } from "../../sessions/event-bus.js"
import { createEventRing } from "../../event-ring.js"
import { createSessionFollowStore } from "../../orchestration/session-follow-store.js"
import { wireSessionFollow } from "../../orchestration/session-follow.js"
import { wireRetirementCleanup } from "../../automation/retirement-cleanup.js"
import { registerOrchestrationTools } from "../../orchestration/orchestration-tools.js"
import { resolveDetach } from "../detach-config.js"
import { createToolJobRegistry, type ToolJobRegistryImpl } from "../registry.js"
import { registerToolJobTools } from "../tools.js"
import { waitAdapterOf } from "../wait-adapters.js"
import { withToolDetach } from "../with-tool-detach.js"
import type { ToolJob } from "../types.js"
import { waitIo } from "./wait-until.js"

const parse = (r: unknown): Record<string, unknown> =>
  JSON.parse((r as { content: Array<{ text: string }> }).content[0]!.text) as Record<string, unknown>

/** An agent whose every turn ends when the test says so. */
function scriptedAgent(sessionId: string) {
  const messages: unknown[] = []
  let resolveTurn: (() => void) | null = null
  const session: AgentSessionLike = {
    sessionId,
    pid: process.pid,
    async *send(message) {
      messages.push(message)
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
    messages,
    finishTurn: () => {
      const r = resolveTurn
      resolveTurn = null
      r?.()
    },
  }
}

describe("session_monitor detach end to end", { timeout: 30_000 }, () => {
  let tmp: string
  let jobsDir: string
  const registries: ToolJobRegistryImpl[] = []

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "monitor-e2e-"))
    jobsDir = join(tmp, "jobs")
  })
  // The registry writes its records in the background: wait for them to land before the directory is removed.
  afterEach(async () => {
    vi.useRealTimers()
    await Promise.all(registries.splice(0).map(r => r.idle()))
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
    const caller = scriptedAgent("acp-chief")
    const child = scriptedAgent("acp-child")
    const chief = sessions.spawnAgent({ workspaceSlug: "default", cwd: "/tmp", agentSession: caller.session, adapterSlug: "claude-code" })
    const kid = sessions.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: child.session,
      adapterSlug: "claude-code",
      parentSessionId: chief.id,
    })

    // The daemon's wiring: a superseded session's follows follow its successor.
    const offRetire = wireRetirementCleanup({
      registry: sessions,
      followStore,
      sentinelStore: { list: () => [] } as never,
      cancelSentinel: async () => undefined,
      log: () => {},
    })
    const jobs = createToolJobRegistry({ dir: jobsDir })
    registries.push(jobs)
    const reports: ToolJob[] = []
    jobs.onSettle(j => reports.push(j))
    // The daemon's wiring (`startToolJobs`): a superseded caller's jobs move to its successor.
    const offHandOver = sessions.onSessionRetired(ev => {
      if (ev.cause === "continued" && ev.continuedTo) jobs.moveCaller(ev.sessionId, ev.continuedTo)
    })
    const raw = new McpServer({ name: "t", version: "0" })
    const server = withToolDetach(raw, {
      callerSessionId: chief.id,
      registry: jobs,
      resolve: resolveDetach,
      injectsArgument: t => t === "session_monitor",
      settings: () => ({ config: { "agentproto/session_monitor": { mode: "always" } } }),
      waitAdapterOf,
    })
    registerOrchestrationTools(server, {
      registry: sessions,
      sessionEvents: bus,
      eventRing: createEventRing(),
      followStore,
      callerSessionId: chief.id,
    })
    registerToolJobTools(server, { registry: jobs, callerSessionId: chief.id, stopWaitMs: 50 })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await raw.connect(b)
    const client = new Client({ name: "c", version: "0" })
    await client.connect(a)
    const monitor = (args: Record<string, unknown>) => client.callTool({ name: "session_monitor", arguments: args })
    const watchers = (id: string): number => sessions.get(id)?.watchers ?? 0
    const startTurn = async (id: string): Promise<void> => {
      await sessions.enqueuePrompt(id, "work", {})
      await waitIo(() => expect(sessions.get(id)?.busy).toBe(true))
    }
    const spawnScripted = (id: string, extra: Record<string, unknown> = {}) => {
      const agent = scriptedAgent(id)
      const desc = sessions.spawnAgent({ workspaceSlug: "default", cwd: "/tmp", agentSession: agent.session, adapterSlug: "claude-code", ...extra })
      return { agent, desc }
    }
    const dispose = (): void => {
      offRetire()
      offHandOver()
      follow.dispose()
      sessions.shutdown()
    }
    return { spawnScripted, bus, sessions, followStore, follow, caller, child, chief, kid, jobs, reports, client, monitor, watchers, startTurn, dispose }
  }

  it("detaches, then a child's turn end settles the job once and sends no digest", async () => {
    const t = await setup()
    await t.startTurn(t.kid.id)
    const detached = parse(await t.monitor({ sessionIds: [t.kid.id], event: "turn-end" }))
    expect(detached).toMatchObject({ detached: true, tool: "session_monitor" })
    expect(t.followStore.list()).toHaveLength(1)
    // The blocking part was released: its watcher is gone, the follow is the only subscription.
    expect(t.watchers(t.kid.id)).toBe(0)

    t.child.finishTurn()
    await waitIo(() => expect(t.reports).toHaveLength(1))
    const job = t.jobs.get(String(detached.jobId))!
    expect(job.status).toBe("done")
    expect(parse(job.result)).toMatchObject({ sessionId: t.kid.id, event: "turn-end", source: "bus" })
    expect(t.followStore.list()).toHaveLength(0)
    await t.follow.flush()
    // No digest reached the caller: its agent never saw a prompt.
    expect(t.caller.messages).toHaveLength(0)
    expect(t.sessions.get(t.chief.id)?.promptQueue ?? []).toHaveLength(0)
    expect(t.reports).toHaveLength(1)
    t.dispose()
  })

  it("tool_job_cancel stops the wait: stopped true, follow gone, watchers at zero, a later event prompts nobody", async () => {
    const t = await setup()
    await t.startTurn(t.kid.id)
    const detached = parse(await t.monitor({ sessionIds: [t.kid.id] }))
    expect(t.followStore.list()).toHaveLength(1)
    const cancelled = parse(await t.client.callTool({ name: "tool_job_cancel", arguments: { jobId: detached.jobId } }))
    expect(cancelled).toMatchObject({ cancelled: true, stopped: true })
    await waitIo(() => expect(t.followStore.list()).toHaveLength(0))
    expect(t.watchers(t.kid.id)).toBe(0)

    t.child.finishTurn()
    await waitIo(() => expect(t.sessions.get(t.kid.id)?.busy).toBe(false))
    await t.follow.flush()
    expect(t.caller.messages).toHaveLength(0)
    expect(t.jobs.get(String(detached.jobId))?.status).toBe("cancelled")
    t.dispose()
  })

  it("cancelAllForCaller (session kill) does the same", async () => {
    const t = await setup()
    await t.startTurn(t.kid.id)
    const detached = parse(await t.monitor({ sessionIds: [t.kid.id] }))
    expect(t.followStore.list()).toHaveLength(1)
    expect(t.jobs.cancelAllForCaller(t.chief.id)).toBe(1)
    await waitIo(() => expect(t.followStore.list()).toHaveLength(0))
    expect(t.watchers(t.kid.id)).toBe(0)

    t.child.finishTurn()
    await waitIo(() => expect(t.sessions.get(t.kid.id)?.busy).toBe(false))
    await t.follow.flush()
    expect(t.caller.messages).toHaveLength(0)
    expect(t.jobs.get(String(detached.jobId))?.status).toBe("cancelled")
    t.dispose()
  })

  it("a child idle before the call stays synchronous: it times out as today and leaves no job, follow or file", async () => {
    const t = await setup()
    await t.startTurn(t.kid.id)
    t.child.finishTurn()
    await waitIo(() => expect(t.sessions.get(t.kid.id)?.busy).toBe(false))

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const pending = t.monitor({ sessionIds: [t.kid.id], event: "turn-end", timeoutMs: 1000 })
    await vi.advanceTimersByTimeAsync(1000)
    const out = parse(await pending)
    expect(out).toMatchObject({ timedOut: true, sessionIds: [t.kid.id] })
    expect(out.detached).toBeUndefined()
    expect(t.followStore.list()).toHaveLength(0)
    expect(t.jobs.listByCaller(t.chief.id)).toEqual([])
    expect(t.reports).toHaveLength(0)
    expect(existsSync(jobsDir) ? readdirSync(jobsDir) : []).toEqual([])
    expect(t.watchers(t.kid.id)).toBe(0)
    t.dispose()
  })

  describe("a restart of the watched session (successor spawned first, then the old row is killed)", () => {
    it("a turn-end monitor survives it and settles on the successor's turn end", async () => {
      const t = await setup()
      await t.startTurn(t.kid.id)
      const detached = parse(await t.monitor({ sessionIds: [t.kid.id], event: "turn-end" }))
      const next = t.spawnScripted("acp-child-2", { parentSessionId: t.chief.id, resumedFrom: t.kid.id })
      expect(t.sessions.get(t.kid.id)?.continuedTo).toBe(next.desc.id)
      t.sessions.kill(t.kid.id, "SIGTERM", "restarted")
      await waitIo(() => expect(t.sessions.get(t.kid.id)?.status).toBe("killed"))
      await t.follow.flush()
      expect(t.jobs.get(String(detached.jobId))?.status).toBe("running")
      expect(t.followStore.list()).toHaveLength(1)
      expect(t.followStore.list()[0]!.selector.sessionIds).toEqual([next.desc.id])

      await t.startTurn(next.desc.id)
      next.agent.finishTurn()
      await waitIo(() => expect(t.reports).toHaveLength(1))
      expect(parse(t.jobs.get(String(detached.jobId))!.result)).toMatchObject({ sessionId: next.desc.id, event: "turn-end" })
      expect(t.caller.messages).toHaveLength(0)
      t.dispose()
    })

    it("an exit monitor settles once, on the successor's exit and not on the restart's kill", async () => {
      const t = await setup()
      await t.startTurn(t.kid.id)
      const detached = parse(await t.monitor({ sessionIds: [t.kid.id], event: "exited" }))
      const next = t.spawnScripted("acp-child-2", { parentSessionId: t.chief.id, resumedFrom: t.kid.id })
      t.sessions.kill(t.kid.id, "SIGTERM", "restarted")
      await waitIo(() => expect(t.sessions.get(t.kid.id)?.status).toBe("killed"))
      await t.follow.flush()
      expect(t.jobs.get(String(detached.jobId))?.status).toBe("running")

      t.sessions.kill(next.desc.id, "SIGTERM", "operator-stopped")
      await waitIo(() => expect(t.reports).toHaveLength(1))
      expect(parse(t.jobs.get(String(detached.jobId))!.result)).toMatchObject({ sessionId: next.desc.id, event: "exited" })
      expect(t.followStore.list()).toHaveLength(0)
      t.dispose()
    })

    it("a plain kill with no successor ends the watch and fails the job (guard)", async () => {
      const t = await setup()
      await t.startTurn(t.kid.id)
      const detached = parse(await t.monitor({ sessionIds: [t.kid.id], event: "turn-end" }))
      t.sessions.kill(t.kid.id, "SIGTERM", "operator-stopped")
      await waitIo(() => expect(t.jobs.get(String(detached.jobId))?.status).toBe("failed"))
      expect(t.followStore.list()).toHaveLength(0)
      t.dispose()
    })
  })

  describe("a restart of the CALLER", () => {
    it("the job moves to the successor, whose claim sees a live caller: the report is the one prompt, no digest", async () => {
      const t = await setup()
      await t.startTurn(t.kid.id)
      const detached = parse(await t.monitor({ sessionIds: [t.kid.id], event: "turn-end" }))
      const chief2 = t.spawnScripted("acp-chief-2", { resumedFrom: t.chief.id })
      t.sessions.kill(t.chief.id, "SIGTERM", "restarted")
      await waitIo(() => expect(t.sessions.get(t.chief.id)?.status).toBe("killed"))
      expect(t.followStore.list()[0]!.follower).toBe(chief2.desc.id)
      // The job moved with the follow: its report goes to the live successor, not to the retired row.
      expect(t.jobs.get(String(detached.jobId))?.callerSessionId).toBe(chief2.desc.id)
      expect(t.jobs.openCount(t.chief.id)).toBe(0)
      expect(t.jobs.openCount(chief2.desc.id)).toBe(1)

      t.child.finishTurn()
      await waitIo(() => expect(t.reports).toHaveLength(1))
      await t.follow.flush()
      // The claim saw a live caller (the successor) and kept the digest back: the job report is the only
      // prompt for this job, and it is addressed to the successor.
      expect(t.reports[0]!.callerSessionId).toBe(chief2.desc.id)
      expect(chief2.agent.messages).toHaveLength(0)
      expect(t.caller.messages).toHaveLength(0)
      expect(t.jobs.get(String(detached.jobId))?.status).toBe("done")
      expect(t.followStore.list()).toHaveLength(0)
      t.dispose()
    })
  })
})
