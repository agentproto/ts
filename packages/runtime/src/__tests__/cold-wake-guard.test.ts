/**
 * Cold-wake guard: a prompt reaching an idle, large-context session whose
 * provider prompt cache has gone cold is delivered to a fresh continuation
 * (checkpoint first) instead of replaying the history on the old session.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { CONTEXT_CONTINUITY_DEFAULTS, type ContextContinuityColdWakeGuard } from "../lifecycle/context-continuity.js"
import type { AgentAdapterResolver } from "../http/http-server.js"
import { createSessionsRegistry, type AgentSessionLike, type AgentStreamEvent, type SessionsRegistry } from "../sessions/sessions.js"

interface Harness extends AgentSessionLike {
  prompts: string[]
}

function harness(used: number, size = 100, gate?: Promise<void>): Harness {
  const h: Harness = {
    sessionId: "acp-cold",
    prompts: [],
    async *send(message): AsyncIterable<AgentStreamEvent> {
      const text = (Array.isArray(message) ? message : [message])
        .map(b => (typeof b === "string" ? b : ((b as { text?: string } | undefined)?.text ?? "")))
        .join("")
      h.prompts.push(text)
      if (gate) await gate
      yield { kind: "text-delta", text: "ok" }
      yield { kind: "usage_update", size, used }
      yield { kind: "turn-end" }
    },
    async cancel() {},
    async close() {},
  }
  return h
}

const MIN = 60_000

describe("cold-wake guard", () => {
  let tmp: string
  let reg: SessionsRegistry
  let nowMs: number
  let fresh: Harness[]
  let freshUsed = 1
  let freshGate: Promise<void> | undefined

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "cold-wake-"))
    fresh = []
    freshUsed = 1
    freshGate = undefined
    nowMs = Date.now()
    const resolveAgentAdapter: AgentAdapterResolver = async () => ({
      startSession: async () => {
        const f = harness(freshUsed, 100, freshGate)
        fresh.push(f)
        return f
      },
      commandPreview: "fake",
    })
    reg = createSessionsRegistry({ persist: false, transcriptDir: tmp, resolveAgentAdapter, coldWakeNowMs: () => nowMs })
  })
  afterEach(async () => {
    reg.shutdown()
    await reg.settlePendingWrites()
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const spawn = (h: Harness, guard?: ContextContinuityColdWakeGuard, extra?: Record<string, unknown>) =>
    reg.spawnAgent({
      workspaceSlug: "default",
      cwd: tmp,
      agentSession: h,
      adapterSlug: "fake",
      label: "worker",
      // Manual mode: no percent ladder, no auto-compaction, only the guard acts.
      contextContinuity: {
        ...CONTEXT_CONTINUITY_DEFAULTS,
        mode: "manual",
        autoCompactAtTokens: 0,
        ...(guard ? { coldWakeGuard: guard } : {}),
      },
      ...extra,
    })

  const AUTO = { mode: "auto", atPct: 50, idleMinutes: 60 } as const

  it("off by default: a cold, full session keeps the prompt", async () => {
    const h = harness(70)
    const { id } = spawn(h)
    await reg.sendPrompt(id, "first")
    nowMs += 120 * MIN
    await reg.sendPrompt(id, "second")
    expect(h.prompts).toEqual(["first", "second"])
    expect(fresh).toHaveLength(0)
    expect(reg.get(id)?.status).toBe("running")
  })

  it("auto, 70% and idle 61 min: the prompt goes to the continuation, the source is retired", async () => {
    const parent = spawn(harness(1))
    const h = harness(70)
    const { id } = spawn(h, AUTO, { parentSessionId: parent.id })
    await reg.sendPrompt(id, "first")
    nowMs += 61 * MIN
    await reg.sendPrompt(id, "wake up")
    await vi.waitFor(() => expect(fresh).toHaveLength(1), { timeout: 5_000 })
    await vi.waitFor(() => expect(fresh[0]!.prompts.some(p => p === "wake up")).toBe(true), { timeout: 5_000 })
    expect(h.prompts).toEqual(["first"])
    const old = reg.get(id)
    expect(old?.status).toBe("killed")
    const next = reg.get(old!.continuedTo!)
    expect(next).toMatchObject({ label: "worker", parentSessionId: parent.id })
  })

  it("auto, 70% and idle 59 min: the prompt stays on the session", async () => {
    const h = harness(70)
    const { id } = spawn(h, AUTO)
    await reg.sendPrompt(id, "first")
    nowMs += 59 * MIN
    await reg.sendPrompt(id, "second")
    expect(h.prompts).toEqual(["first", "second"])
    expect(fresh).toHaveLength(0)
  })

  it("auto, 40% and idle 61 min: the prompt stays on the session", async () => {
    const h = harness(40)
    const { id } = spawn(h, AUTO)
    await reg.sendPrompt(id, "first")
    nowMs += 61 * MIN
    await reg.sendPrompt(id, "second")
    expect(h.prompts).toEqual(["first", "second"])
    expect(fresh).toHaveLength(0)
  })

  it("the rapid-continuation cap still applies: a fast chain stops being continued", async () => {
    freshUsed = 70
    const first = harness(70)
    let { id } = spawn(first, AUTO)
    await reg.sendPrompt(id, "first")
    // Each wake continues the session; every link lives well under 15 minutes
    // of real time, so the third continuation is refused.
    for (let hop = 1; hop <= 2; hop++) {
      nowMs += 61 * MIN
      await reg.sendPrompt(id, `wake ${hop}`)
      await vi.waitFor(() => expect(fresh).toHaveLength(hop), { timeout: 5_000 })
      const next = reg.get(id)?.continuedTo
      expect(next).toBeDefined()
      id = next!
      await vi.waitFor(() => expect(fresh[hop - 1]!.prompts.some(p => p === `wake ${hop}`)).toBe(true), { timeout: 5_000 })
    }
    nowMs += 61 * MIN
    await reg.sendPrompt(id, "wake 3")
    expect(fresh).toHaveLength(2)
    expect(fresh[1]!.prompts).toContain("wake 3")
    expect(reg.get(id)?.status).toBe("running")
  })

  it("a busy session is never continued by the guard", async () => {
    let release!: () => void
    const gate = new Promise<void>(r => (release = r))
    let hold = false
    const h = harness(70)
    const base = h.send.bind(h)
    let started = false
    h.send = async function* (message) {
      if (hold) {
        started = true
        await gate
      }
      yield* base(message)
    }
    const { id } = spawn(h, AUTO)
    await reg.sendPrompt(id, "first")
    hold = true
    const running = reg.sendPrompt(id, "second").catch(() => undefined)
    await vi.waitFor(() => expect(started).toBe(true), { timeout: 5_000 })
    nowMs += 120 * MIN
    // The session is busy: a third prompt queues behind the turn, no continuation.
    const res = await reg.enqueuePrompt(id, "third", { queue: true })
    expect(res).toMatchObject({ queued: true })
    expect(fresh).toHaveLength(0)
    release()
    await running
    expect(reg.get(id)?.status).toBe("running")
  })

  it("enqueuePrompt without queue: the prompt is queued on the continuation, never lost", async () => {
    const h = harness(70)
    const { id } = spawn(h, AUTO)
    await reg.sendPrompt(id, "first")
    nowMs += 61 * MIN
    const res = await reg.enqueuePrompt(id, "wake up")
    expect(res.delivery).not.toBe("duplicate")
    const old = reg.get(id)
    expect(old?.status).toBe("killed")
    expect(old?.continuedTo).toBeDefined()
    await vi.waitFor(() => expect(fresh[0]?.prompts).toContain("wake up"), { timeout: 5_000 })
    expect(h.prompts).toEqual(["first"])
  })

  it("enqueuePrompt with queue: false behaves the same", async () => {
    const h = harness(70)
    const { id } = spawn(h, AUTO)
    await reg.sendPrompt(id, "first")
    nowMs += 61 * MIN
    await reg.enqueuePrompt(id, "wake up", { queue: false })
    await vi.waitFor(() => expect(fresh[0]?.prompts).toContain("wake up"), { timeout: 5_000 })
  })

  it("sendPrompt awaits the prompt's own turn on the continuation", async () => {
    let release!: () => void
    freshGate = new Promise<void>(r => (release = r))
    const h = harness(70)
    const { id } = spawn(h, AUTO)
    await reg.sendPrompt(id, "first")
    nowMs += 61 * MIN
    let settled = false
    const sent = reg.sendPrompt(id, "wake up", { system: "preamble" }).then(() => {
      settled = true
    })
    await vi.waitFor(() => expect(fresh).toHaveLength(1), { timeout: 5_000 })
    const next = reg.get(id)!.continuedTo!
    // The redirected prompt keeps its `system` slice.
    await vi.waitFor(
      () => expect(reg.get(next)?.promptQueue?.find(p => p.message === "wake up")?.system).toBe("preamble"),
      { timeout: 5_000 },
    )
    // The continuation is held in its checkpoint turn: the wake prompt has not run yet.
    await new Promise(r => setTimeout(r, 50))
    expect(settled).toBe(false)
    release()
    await sent
    // Resolved only once the wake turn itself ran on the continuation.
    expect(fresh[0]!.prompts).toContain("wake up")
  })

  it("after a refusal the guard stops trying on that session", async () => {
    // No adapter resolver: every continuation is refused.
    const bare = createSessionsRegistry({ persist: false, transcriptDir: tmp, coldWakeNowMs: () => nowMs })
    try {
      const h = harness(70)
      const { id } = bare.spawnAgent({
        workspaceSlug: "default",
        cwd: tmp,
        agentSession: h,
        adapterSlug: "fake",
        contextContinuity: { ...CONTEXT_CONTINUITY_DEFAULTS, mode: "manual", autoCompactAtTokens: 0, coldWakeGuard: AUTO },
      })
      await bare.sendPrompt(id, "first")
      for (const prompt of ["second", "third"]) {
        nowMs += 61 * MIN
        await bare.sendPrompt(id, prompt)
      }
      expect(h.prompts).toEqual(["first", "second", "third"])
      expect(bare.get(id)?.status).toBe("running")
      const tail = bare.readOutputTail(id, 200)
      // One attempt, logged apart from its outcome, and no retry afterwards.
      expect(tail.filter(line => line.includes("trying to continue fresh"))).toHaveLength(1)
      expect(tail.filter(line => line.includes("continuation refused"))).toHaveLength(1)
    } finally {
      bare.shutdown()
      await bare.settlePendingWrites()
    }
  })

  // The HTTP prompt route stamps no source; the chat route stamps `http:chat`.
  it.each([undefined, "http:chat"])("a prompt from outside the daemon (source %s) is guarded", async source => {
    const h = harness(70)
    const { id } = spawn(h, AUTO)
    await reg.sendPrompt(id, "first")
    nowMs += 61 * MIN
    await reg.enqueuePrompt(id, "wake up", { origin: "user", ...(source ? { source } : {}) })
    expect(reg.get(id)?.continuedTo).toBeDefined()
    await vi.waitFor(() => expect(fresh[0]?.prompts).toContain("wake up"), { timeout: 5_000 })
  })

  it.each([
    "agent:sess_parent", // agent_prompt from a session
    "policy:supervisor-nudge",
    "policy:supervisor-judge",
    "workflow:agent-step",
    "cron",
    "daemon:task-idle",
    "child:sess_child",
  ])("an automated prompt (source %s) stays on the session", async source => {
    const h = harness(70)
    const { id } = spawn(h, AUTO)
    await reg.sendPrompt(id, "first")
    nowMs += 61 * MIN
    await reg.sendPrompt(id, "automated", { source })
    expect(h.prompts).toEqual(["first", "automated"])
    expect(fresh).toHaveLength(0)
    expect(reg.get(id)?.status).toBe("running")
  })

  it("coldWakeGuard: false keeps a source-less prompt on the session (agent_prompt from an operator)", async () => {
    const h = harness(70)
    const { id } = spawn(h, AUTO)
    await reg.sendPrompt(id, "first")
    nowMs += 61 * MIN
    await reg.enqueuePrompt(id, "from agent_prompt", { queue: true, coldWakeGuard: false })
    await vi.waitFor(() => expect(h.prompts).toEqual(["first", "from agent_prompt"]), { timeout: 5_000 })
    expect(fresh).toHaveLength(0)
    expect(reg.get(id)?.status).toBe("running")
  })
})
