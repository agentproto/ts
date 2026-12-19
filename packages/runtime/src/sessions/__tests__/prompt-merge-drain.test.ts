/**
 * Drain-time fusion of queued prompts (`dispatchQueuedPrompt`): a run of
 * consecutive plain prompts from the same source becomes ONE turn, bounded by
 * `MERGED_PROMPT_MAX_ITEMS` / `MERGED_PROMPT_MAX_CHARS`. A "Send now" delivery
 * (drained with `onlyId`), a steerable item and a typed envelope never fuse
 * with a plain prompt; the tickets of fused items start and end with the
 * turn that absorbed them.
 */

import { describe, it, expect } from "vitest"

import {
  createSessionsRegistry,
  type AgentSessionLike,
  type PromptTicketEvent,
} from "../sessions.js"
import { MERGED_PROMPT_MAX_CHARS, MERGED_PROMPT_MAX_ITEMS } from "../prompt-queue.js"

/** `runAgentTurn` auto-wraps a raw string prompt into a single ACP text
 *  content block before handing it to `agentSession.send()`. */
function wrapped(text: string): string {
  return JSON.stringify({ type: "text", text })
}

/** Turns listed in `hangTurns` wait for `release(turn)`; every other turn
 *  completes the instant it starts. Each `send()` is recorded in order. */
function gatedAgentSession(hangTurns: readonly number[] = [1]): {
  agent: AgentSessionLike
  release: (turn?: number) => void
  events: string[]
} {
  const events: string[] = []
  let turn = 0
  const gates = new Map<number, { promise: Promise<void>; release: () => void }>()
  for (const t of hangTurns) {
    let release!: () => void
    const promise = new Promise<void>(resolve => {
      release = resolve
    })
    gates.set(t, { promise, release })
  }
  const agent: AgentSessionLike = {
    sessionId: "gated-session",
    async *send(message: unknown) {
      turn++
      events.push(`turn${turn}-start:${JSON.stringify(message)}`)
      if (hangTurns.includes(turn)) await gates.get(turn)!.promise
      yield { kind: "turn-end", reason: "completed" }
    },
    async cancel() {
      gates.get(turn)?.release()
    },
    async close() {},
  }
  return { agent, release: (t = 1) => gates.get(t)?.release(), events }
}

async function waitUntil(fn: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now()
  while (!fn()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitUntil: condition not met within ${timeoutMs}ms`)
    }
    await new Promise(resolve => setTimeout(resolve, 1))
  }
}

/** A few macrotask hops — long enough for any fire-and-forget drain to
 *  have dispatched if it was going to. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise(resolve => setTimeout(resolve, 1))
}

function spawn(hangTurns: readonly number[] = [1]) {
  const reg = createSessionsRegistry({ persist: false })
  const fake = gatedAgentSession(hangTurns)
  const desc = reg.spawnAgent({
    workspaceSlug: "default",
    cwd: "/tmp",
    agentSession: fake.agent,
    adapterSlug: "fake",
  })
  return { reg, id: desc.id, ...fake }
}

describe("drain fusion of same-source plain prompts", () => {
  it("fuses a run of queued plain prompts into ONE turn, in order", async () => {
    const { reg, id, events, release } = spawn()
    const first = reg.sendPrompt(id, "first")
    await Promise.resolve()
    await reg.enqueuePrompt(id, "second", { queue: true })
    await reg.enqueuePrompt(id, "third", { queue: true })

    release()
    await first
    await waitUntil(() => events.length === 2)

    expect(events).toEqual([
      `turn1-start:${wrapped("first")}`,
      `turn2-start:${wrapped("second\n\nthird")}`,
    ])
    expect(reg.get(id)?.promptQueue).toEqual([])
    reg.shutdown()
  })

  it("never fuses prompts from different sources", async () => {
    const { reg, id, events, release } = spawn()
    const first = reg.sendPrompt(id, "first")
    await Promise.resolve()
    await reg.enqueuePrompt(id, "human note", { queue: true })
    await reg.enqueuePrompt(id, "agent report", { queue: true, source: "agent:sess_other" })

    release()
    await first
    await waitUntil(() => events.length === 3)

    expect(events).toEqual([
      `turn1-start:${wrapped("first")}`,
      `turn2-start:${wrapped("human note")}`,
      `turn3-start:${wrapped("agent report")}`,
    ])
    reg.shutdown()
  })

  it("never fuses a slash command: a leading `/` stays alone in its turn", async () => {
    const { reg, id, events, release } = spawn()
    const first = reg.sendPrompt(id, "first")
    await Promise.resolve()
    await reg.enqueuePrompt(id, "before", { queue: true })
    await reg.enqueuePrompt(id, "/model sonnet", { queue: true })
    await reg.enqueuePrompt(id, "/help", { queue: true })
    await reg.enqueuePrompt(id, "after", { queue: true })

    release()
    await first
    await waitUntil(() => events.length === 5)

    expect(events).toEqual([
      `turn1-start:${wrapped("first")}`,
      `turn2-start:${wrapped("before")}`,
      `turn3-start:${wrapped("/model sonnet")}`,
      `turn4-start:${wrapped("/help")}`,
      `turn5-start:${wrapped("after")}`,
    ])
    reg.shutdown()
  })

  it("never fuses across a typed envelope (each side keeps its own turn)", async () => {
    const { reg, id, events, release } = spawn()
    const first = reg.sendPrompt(id, "first")
    await Promise.resolve()
    await reg.enqueuePrompt(id, "before envelope", { queue: true })
    await reg.enqueuePrompt(id, "child says hi", {
      queue: true,
      source: "child:sess_child",
      envelope: {
        id: "msg_abc12345",
        ts: new Date().toISOString(),
        to: id,
        from: { sessionId: "sess_child", relation: "child" },
        kind: "report",
        urgency: "next-turn",
        text: "child says hi",
      },
    })
    await reg.enqueuePrompt(id, "after envelope", { queue: true })

    release()
    await first
    await waitUntil(() => events.length === 4)

    expect(events[0]).toEqual(`turn1-start:${wrapped("first")}`)
    expect(events[1]).toEqual(`turn2-start:${wrapped("before envelope")}`)
    // events[2] is the rendered envelope turn.
    expect(events[3]).toEqual(`turn4-start:${wrapped("after envelope")}`)
    reg.shutdown()
  })

  it("caps one fused turn at MERGED_PROMPT_MAX_ITEMS messages", async () => {
    const { reg, id, events, release } = spawn()
    const first = reg.sendPrompt(id, "first")
    await Promise.resolve()
    const messages = Array.from({ length: MERGED_PROMPT_MAX_ITEMS + 2 }, (_, i) => `m${i}`)
    for (const m of messages) await reg.enqueuePrompt(id, m, { queue: true })

    release()
    await first
    await waitUntil(() => events.length === 3)

    expect(events[1]).toEqual(
      `turn2-start:${wrapped(messages.slice(0, MERGED_PROMPT_MAX_ITEMS).join("\n\n"))}`
    )
    expect(events[2]).toEqual(
      `turn3-start:${wrapped(messages.slice(MERGED_PROMPT_MAX_ITEMS).join("\n\n"))}`
    )
    reg.shutdown()
  })

  it("caps one fused turn at MERGED_PROMPT_MAX_CHARS characters", async () => {
    const { reg, id, events, release } = spawn()
    const first = reg.sendPrompt(id, "first")
    await Promise.resolve()
    const big = "x".repeat(MERGED_PROMPT_MAX_CHARS - 5_000)
    const tooBig = "y".repeat(6_000)
    const small = "z".repeat(10)
    await reg.enqueuePrompt(id, big, { queue: true })
    await reg.enqueuePrompt(id, tooBig, { queue: true })
    await reg.enqueuePrompt(id, small, { queue: true })

    release()
    await first
    await waitUntil(() => events.length === 3)

    // big + tooBig would exceed the char cap: the head keeps the bigger run,
    // and the following prompts drain together on their own.
    expect(events[1]).toEqual(`turn2-start:${wrapped(big)}`)
    expect(events[2]).toEqual(`turn3-start:${wrapped(`${tooBig}\n\n${small}`)}`)
    reg.shutdown()
  })

  it("a Stop still holds the queue: nothing drains until the next natural turn end", async () => {
    const { reg, id, events } = spawn()
    const first = reg.sendPrompt(id, "first")
    await Promise.resolve()
    await reg.enqueuePrompt(id, "q1", { queue: true })
    await reg.enqueuePrompt(id, "q2", { queue: true })

    await reg.interruptSession(id)
    await first
    await settle()

    expect(events).toEqual([`turn1-start:${wrapped("first")}`])
    expect(reg.get(id)?.promptQueue?.map(p => p.message)).toEqual(["q1", "q2"])
    reg.shutdown()
  })
})

describe("Send now (deliverQueuedPrompt) delivers exactly one item", () => {
  it("on an idle session with a held queue, drains only the requested item", async () => {
    const { reg, id, events } = spawn()
    const first = reg.sendPrompt(id, "first")
    await Promise.resolve()
    await reg.enqueuePrompt(id, "A", { queue: true })
    await reg.enqueuePrompt(id, "B", { queue: true })
    const aId = reg.get(id)?.promptQueue?.[0]?.id
    expect(aId).toBeTruthy()

    // Stop holds the queue and leaves the session idle.
    await reg.interruptSession(id)
    await first

    await expect(reg.deliverQueuedPrompt(id, aId!)).resolves.toEqual({
      delivered: true,
      interrupted: false,
    })
    await waitUntil(() => events.length === 3)

    expect(events).toEqual([
      `turn1-start:${wrapped("first")}`,
      `turn2-start:${wrapped("A")}`,
      `turn3-start:${wrapped("B")}`,
    ])
    reg.shutdown()
  })
})

describe("tickets of fused prompts", () => {
  it("start and end with the absorbing turn", async () => {
    const { reg, id, release } = spawn()
    const tickets: PromptTicketEvent[] = []
    reg.onPromptTicket(ev => tickets.push(ev))

    await reg.enqueuePrompt(id, "head", { promptId: "t_head" })
    await waitUntil(() => reg.get(id)?.busy === true)
    await reg.enqueuePrompt(id, "second", { queue: true, promptId: "t_second" })
    await reg.enqueuePrompt(id, "third", { queue: true, promptId: "t_third" })

    release()
    await waitUntil(() => tickets.filter(e => e.type === "ended").length === 3)

    const of = (promptId: string) => tickets.filter(e => e.promptId === promptId).map(e => e.type)
    // Every ticket of the fused turn starts and ends with it.
    expect(of("t_head")).toEqual(["started", "ended"])
    expect(of("t_second")).toEqual(["started", "ended"])
    expect(of("t_third")).toEqual(["started", "ended"])
    // …with the same turn outcome.
    const ended = tickets.filter(e => e.type === "ended")
    expect(new Set(ended.map(e => (e.type === "ended" ? e.reason : undefined)))).toEqual(
      new Set(["completed"])
    )
    reg.shutdown()
  })

  it("a fused ticket is in-flight during the turn, and its cancel interrupts that turn", async () => {
    const { reg, id, release } = spawn([1, 2])
    const tickets: PromptTicketEvent[] = []
    reg.onPromptTicket(ev => tickets.push(ev))

    await reg.enqueuePrompt(id, "head", { promptId: "t_head" })
    await waitUntil(() => reg.get(id)?.busy === true)
    await reg.enqueuePrompt(id, "second", { queue: true, promptId: "t_second" })
    await reg.enqueuePrompt(id, "third", { queue: true, promptId: "t_third" })

    release(1)
    await waitUntil(
      () => tickets.some(e => e.promptId === "t_third" && e.type === "started"),
      5000
    )
    // The fused ticket rides the absorbing turn: it is not "unknown".
    expect(reg.promptTicketState(id, "t_third")).toBe("in-flight")
    expect(await reg.cancelPromptTicket(id, "t_third")).toEqual({ outcome: "interrupted" })
    await waitUntil(() => tickets.some(e => e.promptId === "t_third" && e.type === "ended"))
    expect(
      tickets.find(e => e.promptId === "t_third" && e.type === "ended")
    ).toMatchObject({ interrupted: true })
    reg.shutdown()
  })
})
