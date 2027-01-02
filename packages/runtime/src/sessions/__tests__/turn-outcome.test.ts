import { describe, expect, it, vi } from "vitest"
import { CONTEXT_CONTINUITY_DEFAULTS, type ResolvedContextContinuityPolicy } from "../../lifecycle/context-continuity.js"
import { createSessionEventBus, type SessionEvent } from "../event-bus.js"
import { createSessionsRegistry, type AgentSessionLike } from "../sessions.js"

type Turn = Array<Record<string, unknown> & { kind: string }>

/** A registry whose turn boundary waits on a profile read until `release`. */
function setup(turns: Turn[], policy: Partial<ResolvedContextContinuityPolicy> = {}) {
  const waiting: Array<() => void> = []
  const events: SessionEvent[] = []
  const bus = createSessionEventBus()
  bus.on("session:turn-end", event => events.push(event))
  const registry = createSessionsRegistry({
    persist: false,
    sessionEvents: bus,
    quotaWatch: {
      reader: { readRemainingQuota: async () => undefined },
      resolveProfile: () => new Promise(resolve => waiting.push(() => resolve(undefined))),
      minIntervalMs: 0,
    },
  } as Parameters<typeof createSessionsRegistry>[0])
  const agentSession = {
    sessionId: "acp-outcome",
    async *send() { yield* turns.shift() ?? [] },
    async cancel() {},
    async close() {},
  } as unknown as AgentSessionLike
  const { id } = registry.spawnAgent({
    workspaceSlug: "default",
    cwd: "/tmp",
    agentSession,
    adapterSlug: "claude-code",
    accessProfile: { profileRef: "main", label: "Main", endpoint: "anthropic", method: "oauth-bearer" },
    contextContinuity: { ...CONTEXT_CONTINUITY_DEFAULTS, handoffAtQuotaRemaining: 10, ...policy },
  })
  /** Run one turn and stop where it is visible but still waiting. */
  const turn = async (n: number) => {
    const sent = registry.sendPrompt(id, "go")
    await vi.waitFor(() => expect(waiting).toHaveLength(1))
    const visible = { ...registry.get(id)! }
    expect(visible.turnsCompleted).toBe(n)
    expect(events).toHaveLength(n - 1)
    return { visible, finish: async () => { waiting.shift()!(); await sent; return registry.get(id)! } }
  }
  return { registry, events, turn }
}

describe("turn outcome", () => {
  it("is readable as soon as the finished turn is visible", async () => {
    const { registry, events, turn } = setup([
      [{ kind: "turn-end", reason: "end_turn" }],
      [{ kind: "text-delta", text: "done" }, { kind: "turn-end", reason: "max_tokens" }],
    ])
    const first = await turn(1)
    expect(first.visible).toMatchObject({ lastTurnEmpty: true, lastTurnReason: "end_turn" })
    await first.finish()

    // The previous turn's outcome must not be read as this one's.
    const second = await turn(2)
    expect(second.visible.lastTurnEmpty).toBeUndefined()
    expect(second.visible.lastTurnReason).toBe("max_tokens")
    await second.finish()
    expect(events).toMatchObject([{ empty: true, reason: "end_turn" }, { reason: "max_tokens" }])
    expect(events[1]).not.toHaveProperty("empty")
    registry.shutdown()
  })

  it("stays not empty when the turn boundary asks a question", async () => {
    const { registry, events, turn } = setup(
      [[{ kind: "usage_update", size: 100, used: 25 }, { kind: "turn-end", reason: "end_turn" }]],
      { mode: "ask", warnAtPct: 10, compactAtPct: 15, continueFreshAtPct: 20, hardStopAtPct: 90 },
    )
    const settled = await (await turn(1)).finish()
    expect(settled.awaitingInput).toBe(true)
    expect(settled.lastTurnEmpty).toBeUndefined()
    expect(events[0]).not.toHaveProperty("empty")
    registry.shutdown()
  })
})
