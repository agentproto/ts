/**
 * A reminder set for a named agent reaches it after it has a new session, and
 * never reaches an unrelated session that only shares a label.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createCronScheduler, type CronScheduler } from "../../automation/cron-scheduler.js"
import { createSessionEventBus, type SessionEventBus } from "../../sessions/event-bus.js"
import { promptText } from "../../sessions/prompt-queue.js"
import {
  createSessionsRegistry,
  type AgentSessionLike,
  type SessionDescriptor,
  type SessionsRegistry,
} from "../../sessions/sessions.js"

type Row = Partial<SessionDescriptor> & { id: string }

/** An agent whose turns last until `release()`; records every message it got. */
function gatedAgent(sessionId: string) {
  const received: string[] = []
  const waiting: Array<() => void> = []
  let open = false
  const session: AgentSessionLike = {
    sessionId,
    async *send(message) {
      received.push(promptText(message))
      if (!open) await new Promise<void>(resolve => waiting.push(resolve))
      yield { kind: "turn-end", reason: "completed" }
    },
    async cancel() {},
    async close() {},
  }
  return {
    session,
    received,
    release: () => {
      open = true
      for (const resolve of waiting.splice(0)) resolve()
    },
    hold: () => {
      open = false
    },
  }
}

describe("cron reminders follow a named agent (real registry)", () => {
  let dir: string
  let registry: SessionsRegistry
  let events: SessionEventBus
  let scheduler: CronScheduler
  const resumed = gatedAgent("acp_resumed")
  const resumeAgent = vi.fn(async () => resumed.session)

  function setup(rows: Row[] = []): void {
    const persistPath = join(dir, "sessions.json")
    writeFileSync(
      persistPath,
      JSON.stringify({
        savedAt: "2026-01-01T00:00:00Z",
        sessions: rows.map(r => ({
          kind: "agent-cli",
          workspaceSlug: "default",
          command: "mock (agent)",
          pid: null,
          status: "exited",
          startedAt: "2026-01-01T00:00:00Z",
          busy: false,
          adapterSlug: "mock",
          adapterSessionId: `acp-${r.id}`,
          cwd: dir,
          ...r,
        })),
      }),
    )
    events = createSessionEventBus()
    const sessionEvents = events
    registry = createSessionsRegistry({ persistPath, sessionEvents, resumeAgent })
    scheduler = createCronScheduler({ sessionEvents, registry, workspace: dir })
  }

  const spawn = (agent: { session: AgentSessionLike }, label?: string): SessionDescriptor =>
    registry.spawnAgent({
      workspaceSlug: "default",
      cwd: dir,
      adapterSlug: "mock",
      agentSession: agent.session,
      ...(label ? { label } : {}),
    })

  /** A live session holding agent identity `name`, answering at once. */
  const live = (name: string) => {
    const agent = gatedAgent(`acp_${name}_${Math.random()}`)
    agent.release()
    const desc = spawn(agent, name)
    registry.setOperatorLabel(desc.id, name)
    return { id: desc.id, received: agent.received }
  }

  const remind = (action: { sessionId?: string; agent?: string }) =>
    scheduler.create({ schedule: "* * * * *", action: { kind: "prompt-session", prompt: "status?", ...action } })

  /** A job as stored before names were recorded: it holds the raw id. */
  const storedById = async (sessionId: string) => {
    const job = await remind({ agent: "placeholder" })
    job.action = { kind: "prompt-session", sessionId, prompt: "status?" }
    return job
  }

  const named = (id: string, extra: Partial<SessionDescriptor> = {}): Row => ({
    id,
    label: "keeper",
    operatorLabel: "keeper",
    status: "killed",
    endedReason: "operator-stopped",
    ...extra,
  })

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cron-named-"))
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"], now: new Date("2026-01-05T10:00:30Z") })
  })

  afterEach(() => {
    scheduler.shutdown()
    registry.shutdown()
    vi.useRealTimers()
    rmSync(dir, { recursive: true, force: true })
  })

  it("records the agent name for the id of a named agent, and follows the relaunched agent", async () => {
    setup([named("sess_first", { succeededBy: "sess_gone" })])
    const now = live("keeper")

    const job = await remind({ sessionId: "sess_first" })
    expect(job.action).toMatchObject({ agent: "keeper", fromSessionId: "sess_first" })
    expect(job.action).not.toHaveProperty("sessionId")

    const { result } = await scheduler.run(job.id)
    expect(result?.ok).toBe(true)
    await vi.waitFor(() => expect(now.received).toEqual(["status?"]))
  })

  it("does the same on update", async () => {
    setup([named("sess_first", { succeededBy: "sess_gone" })])
    const job = await remind({ agent: "placeholder" })

    const updated = await scheduler.update(job.id, { action: { kind: "prompt-session", sessionId: "sess_first" } })

    expect(updated.action).toMatchObject({ agent: "keeper", fromSessionId: "sess_first" })
    const repointed = await scheduler.update(job.id, { action: { kind: "prompt-session", agent: "other" } })
    expect(repointed.action).not.toHaveProperty("fromSessionId")
  })

  it("keeps the id of a throwaway executor, and never wakes another one sharing its label", async () => {
    setup([
      { id: "sess_exec", label: "executor", operatorLabel: "executor", status: "killed", endedReason: "operator-stopped" },
    ])
    const other = live("executor")

    const job = await remind({ sessionId: "sess_exec" })
    expect(job.action).toMatchObject({ sessionId: "sess_exec" })
    const { result } = await scheduler.run(job.id)

    expect(result?.ok).toBe(false)
    expect(other.received).toEqual([])
  })

  it("keeps the id of a child session even when it shares a named agent's label", async () => {
    setup([
      named("sess_root", { succeededBy: "sess_gone" }),
      named("sess_child", { parentSessionId: "sess_root" }),
    ])
    const job = await remind({ sessionId: "sess_child" })
    expect(job.action).toMatchObject({ sessionId: "sess_child" })
  })

  it("keeps the id of a session without a label", async () => {
    setup([{ id: "sess_bare", status: "killed", endedReason: "operator-stopped" }])
    const job = await remind({ sessionId: "sess_bare" })
    expect(job.action).toMatchObject({ sessionId: "sess_bare" })
    expect((await scheduler.run(job.id)).result?.ok).toBe(false)
  })

  it("an older job follows the declared successor of its session", async () => {
    setup([named("sess_first", { succeededBy: "sess_second" }), named("sess_second")])
    const now = live("keeper")
    // `sess_first` → declared `sess_second`, itself replaced by the live one.
    registry.setLineageSuccessor("sess_second", now.id)
    const job = await storedById("sess_first")

    const { result } = await scheduler.run(job.id)

    expect(result?.ok).toBe(true)
    await vi.waitFor(() => expect(now.received).toEqual(["status?"]))
    expect(scheduler.get(job.id)?.action).toMatchObject({ sessionId: now.id })
  })

  it("an older job takes the agent name when its lineage is a dead end", async () => {
    setup([named("sess_first", { continuedTo: "sess_second" }), named("sess_second")])
    const now = live("keeper")
    const job = await storedById("sess_first")

    const { result } = await scheduler.run(job.id)

    expect(result?.ok).toBe(true)
    await vi.waitFor(() => expect(now.received).toEqual(["status?"]))
    expect(scheduler.get(job.id)?.action).toMatchObject({ agent: "keeper", fromSessionId: "sess_first" })
  })

  it("fails instead of choosing between two live holders of the name", async () => {
    setup([named("sess_first", { continuedTo: "sess_gone" })])
    const one = live("keeper")
    const two = live("keeper")
    const job = await storedById("sess_first")

    const { result } = await scheduler.run(job.id)

    expect(result?.ok).toBe(false)
    expect(result?.summary).toContain("2 live sessions")
    expect([...one.received, ...two.received]).toEqual([])
  })

  it("says so when no replacement is alive, and marks the failure for the operator", async () => {
    setup([named("sess_first", { succeededBy: "sess_gone" })])
    const failed: unknown[] = []
    events.on("cron:failed", ev => void failed.push(ev))
    const job = await remind({ sessionId: "sess_first" })

    const { result } = await scheduler.run(job.id)

    expect(result?.ok).toBe(false)
    expect(result?.summary).toContain("keeper")
    expect(failed).toEqual([expect.objectContaining({ jobId: job.id, unaddressed: true })])
  })

  it("moves a job owned by a replaced session to the live agent", async () => {
    setup([named("sess_first", { succeededBy: "sess_gone" })])
    const now = live("keeper")
    const job = await scheduler.create({
      schedule: "* * * * *",
      action: { kind: "prompt-session", agent: "keeper", prompt: "status?" },
      ownedBy: "sess_first",
    })
    await vi.advanceTimersByTimeAsync(20_000)
    expect(scheduler.get(job.id)).toMatchObject({ active: true, ownedBy: now.id })
  })
})
