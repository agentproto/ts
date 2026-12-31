/**
 * Delivering several queued prompts as ONE turn (`deliverQueuedBatch`): one
 * interrupt, queue order, every sender and attachment kept, nothing lost.
 */

import { operatorCalls } from "../../__tests__/helpers/operator-calls.js"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import type { IncomingMessage } from "node:http"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createSessionMessage, MESSAGE_PREAMBLE } from "../../messaging/session-message.js"
import { handleQueueDeliver } from "../../http/routes/queue-deliver.js"
import { httpReservedActOf } from "../../operator-proof/http-routes.js"
import { sessionEventsPath } from "../../transcripts/transcript-writer.js"
import { planQueueBatch, QUEUE_BATCH_MAX_CHARS, restoreQueueBatch } from "../queue-batch.js"
import { registerTreeQueueTools } from "../../session-tools/tree-queue.js"
import type { SessionToolsContext } from "../../session-tools/context.js"
import type { QueuedPrompt } from "../prompt-queue.js"
import { createSessionsRegistry, type AgentSessionLike } from "../sessions.js"

/** The first turn hangs until cancel(); later turns end at once. */
function fakeAgent(opts: { firstToolCall?: string } = {}) {
  const sends: unknown[] = []
  let cancels = 0
  let release!: () => void
  const gate = new Promise<void>(resolve => {
    release = resolve
  })
  const agent: AgentSessionLike = {
    sessionId: "batch-session",
    async *send(message: unknown) {
      sends.push(message)
      if (sends.length === 1) {
        if (opts.firstToolCall) {
          yield { kind: "tool-call", toolCallId: "t1", toolName: opts.firstToolCall, arguments: {} }
        }
        await gate
      }
      yield { kind: "turn-end", reason: "completed" }
    },
    async cancel() {
      cancels++
      release()
    },
    async close() {},
  }
  return { agent, sends, cancels: () => cancels, release: () => release() }
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise(resolve => setTimeout(resolve, 2))
}

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "queue-batch-"))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function spawn(fake: ReturnType<typeof fakeAgent>) {
  const reg = operatorCalls(createSessionsRegistry({ persist: false, transcriptDir: dir }))
  const spawnOne = (agentSession: AgentSessionLike, label: string) =>
    reg.spawnAgent({ workspaceSlug: "default", cwd: dir, agentSession, adapterSlug: "fake", label }).id
  const id = spawnOne(fake.agent, "target")
  const sender = spawnOne(fakeAgent().agent, "worker")
  return { reg, id, sender }
}

/** One busy session with a message, a session-sent prompt, a prompt with an
 *  attachment and a plain prompt waiting. */
async function loadedQueue() {
  const fake = fakeAgent()
  const { reg, id, sender } = spawn(fake)
  void reg.sendPrompt(id, "long work")
  await settle()
  const envelope = (text: string) =>
    createSessionMessage({ to: id, from: { sessionId: sender, label: "worker", relation: "child" }, text, kind: "report" })
  await reg.sendMessage(envelope("first: a report"))
  await reg.enqueuePrompt(id, "second: an ask from a session", {
    queue: true,
    source: `agent:${sender}`,
    promptEnvelope: envelope("second: an ask from a session"),
  })
  await reg.enqueuePrompt(
    id,
    [
      { type: "text", text: "third: with a picture" },
      { type: "image", data: "aGk=", mimeType: "image/png" },
    ],
    { queue: true },
  )
  await reg.enqueuePrompt(id, "fourth: from the operator", { queue: true })
  const ids = reg.listQueuedPrompts(id)!.map(q => q.id)
  expect(ids).toHaveLength(4)
  return { reg, id, sender, ids, fake }
}

const records = (id: string): Array<Record<string, any>> => {
  const path = sessionEventsPath(id, dir)
  if (!existsSync(path)) return []
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l))
}

describe("deliverQueuedBatch", () => {
  it("delivers everything as one turn, in order, with one interrupt, senders and attachments kept", async () => {
    const { reg, id, sender, ids, fake } = await loadedQueue()

    const result = await reg.deliverQueuedBatch(id, ids)
    await settle()

    expect(result).toEqual({ delivered: ids, remaining: [], gone: [], interrupted: true })
    expect(fake.cancels()).toBe(1)
    expect(fake.sends).toHaveLength(2)
    expect(reg.listQueuedPrompts(id)).toEqual([])
    const blocks = fake.sends[1] as Array<{ type: string; text?: string }>
    const text = blocks.map(b => b.text ?? `[${b.type}]`).join("\n")
    const order = ["first: a report", "second: an ask", "third: with a picture", "[image]", "fourth: from"]
    expect(order.map(o => text.indexOf(o)).every((at, i, all) => at >= 0 && (i === 0 || at > all[i - 1]!))).toBe(true)
    // Two attested envelopes, each naming the sender; the operator's lines stay outside any.
    expect(text.match(new RegExp(`<agentproto-message [^>]*session="${sender}"`, "g"))).toHaveLength(2)
    expect(text.slice(text.lastIndexOf("</agentproto-message>"))).toContain("fourth: from the operator")
    expect(records(id).some(r => r.kind === "system-prompt" && r.text.includes(MESSAGE_PREAMBLE))).toBe(true)
    const turn = records(id).filter(r => r.kind === "session-message" || r.kind === "user-prompt").slice(1)
    expect(turn.map(r => [r.kind, r.source ?? r.message?.from?.sessionId ?? null])).toEqual([
      ["session-message", sender],
      ["user-prompt", `agent:${sender}`],
      ["user-prompt", null],
      ["user-prompt", null],
    ])
  })

  it("delivers a held queue of an idle session with no interrupt, and ignores ids already gone", async () => {
    const { reg, id, ids, fake } = await loadedQueue()
    await reg.interruptSession(id)
    await settle()
    reg.removeQueuedPrompt(id, ids[1]!)

    const result = await reg.deliverQueuedBatch(id, ids)
    await settle()

    expect(result).toEqual({ delivered: [ids[0], ids[2], ids[3]], remaining: [], gone: [ids[1]], interrupted: false })
    expect(fake.cancels()).toBe(1)
    expect(fake.sends).toHaveLength(2)
  })

  it("leaves a slash command queued and says why", async () => {
    const { reg, id, ids, fake } = await loadedQueue()
    await reg.enqueuePrompt(id, "/clear", { queue: true })
    const slash = reg.listQueuedPrompts(id)!.at(-1)!.id

    const result = await reg.deliverQueuedBatch(id, [...ids, slash])

    expect(result!.delivered).toEqual(ids)
    expect(result!.remaining).toEqual([{ id: slash, reason: "slash_command" }])
    expect(reg.listQueuedPrompts(id)!.map(q => q.id)).toEqual([slash])
    expect(fake.cancels()).toBe(1)
  })

  it("refuses both deliver-now verbs while the harness compacts on its own, leaving the queue", async () => {
    const fake = fakeAgent({ firstToolCall: "Compact conversation" })
    const { reg, id } = spawn(fake)
    void reg.sendPrompt(id, "boot")
    await settle()
    await reg.enqueuePrompt(id, "a", { queue: true })
    await reg.enqueuePrompt(id, "b", { queue: true })
    const ids = reg.listQueuedPrompts(id)!.map(q => q.id)

    await expect(reg.deliverQueuedBatch(id, ids)).rejects.toThrow(/compacting/)
    await expect(reg.deliverQueuedPrompt(id, ids[0]!)).rejects.toThrow(/compacting/)

    expect(fake.cancels()).toBe(0)
    expect(reg.listQueuedPrompts(id)!.map(q => q.id)).toEqual(ids)
    fake.release()
  })

  it("puts the whole batch back, in order, when the turn cannot start", async () => {
    const fake = fakeAgent()
    const { reg, id } = spawn(fake)
    void reg.sendPrompt(id, "long work")
    await settle()
    await reg.enqueuePrompt(id, "a", { queue: true })
    await reg.enqueuePrompt(id, "b", { queue: true })
    const ids = reg.listQueuedPrompts(id)!.map(q => q.id)
    // The session stops being alive while its turn is being cancelled.
    const cancel = fake.agent.cancel.bind(fake.agent)
    fake.agent.cancel = async () => {
      reg.get(id)!.status = "error"
      await cancel()
    }

    const result = await reg.deliverQueuedBatch(id, ids)
    await settle()

    expect(result).toEqual({
      delivered: [],
      remaining: ids.map(q => ({ id: q, reason: "not_dispatched" })),
      gone: [],
      interrupted: true,
    })
    expect(fake.sends).toHaveLength(1)
    expect(reg.listQueuedPrompts(id)!.map(q => q.id)).toEqual(ids)
  })

  it("keeps the rest of the batch queued when its head is cancelled before the turn starts", async () => {
    const { reg, id, ids, fake } = await loadedQueue()
    // An idle, held queue, with a plain prompt at its head (it holds a ticket).
    await reg.interruptSession(id)
    await settle()
    reg.removeQueuedPrompt(id, ids[0]!)

    const pending = reg.deliverQueuedBatch(id, ids.slice(1))
    await reg.cancelPromptTicket(id, ids[1]!)

    expect(await pending).toMatchObject({ delivered: [], gone: [ids[1]] })
    await settle()
    expect(reg.listQueuedPrompts(id)!.map(q => q.id)).toEqual(ids.slice(2))
    expect(fake.sends).toHaveLength(1)
  })
})

describe("deliverQueuedBatch, edge cases", () => {
  it("sends nothing else when every asked item leaves the queue during the interrupt", async () => {
    const fake = fakeAgent()
    const { reg, id } = spawn(fake)
    void reg.sendPrompt(id, "long work")
    await settle()
    for (const text of ["a", "b", "not asked"]) await reg.enqueuePrompt(id, text, { queue: true })
    const ids = reg.listQueuedPrompts(id)!.map(q => q.id)
    const cancel = fake.agent.cancel.bind(fake.agent)
    fake.agent.cancel = async () => {
      reg.removeQueuedPrompt(id, ids[0]!)
      reg.removeQueuedPrompt(id, ids[1]!)
      await cancel()
    }

    const result = await reg.deliverQueuedBatch(id, ids.slice(0, 2))
    await settle()

    expect(result).toEqual({ delivered: [], remaining: [], gone: ids.slice(0, 2), interrupted: true })
    expect(fake.sends).toHaveLength(1)
    expect(reg.listQueuedPrompts(id)!.map(q => q.id)).toEqual([ids[2]])
  })

  it.each([
    ["two sessions, nothing typed", ["agent:one", "cron"], false],
    ["a person in chat beside a session", ["agent:one", "http:chat"], true],
    ["a person on telegram beside a session", ["agent:one", "telegram"], true],
    ["a person on whatsapp beside a session", ["agent:one", "whatsapp"], true],
    ["a person on slack beside a session", ["agent:one", "slack"], true],
    ["a default user prompt beside a session", ["agent:one", "user"], true],
  ])("counts %s as a person only when one wrote", async (_name, sources, human) => {
    const events: Array<Record<string, unknown>> = []
    const sessionEvents = { emit: (e: Record<string, unknown>) => void events.push(e) }
    const reg = operatorCalls(createSessionsRegistry({ persist: false, transcriptDir: dir, sessionEvents: sessionEvents as never }))
    const fake = fakeAgent()
    const id = reg.spawnAgent({ workspaceSlug: "default", cwd: dir, agentSession: fake.agent, adapterSlug: "fake", label: "t" }).id
    void reg.sendPrompt(id, "long work")
    await settle()
    for (const source of sources) await reg.enqueuePrompt(id, `from ${source}`, { queue: true, source })
    reg.get(id)!.humanValidationUntil = Date.now() + 60_000

    await reg.deliverQueuedBatch(id, reg.listQueuedPrompts(id)!.map(q => q.id))
    const started = events.filter(e => e.type === "session:turn-start").at(-1)!

    expect(started.unattributed ?? false).toBe(human)
    expect(reg.get(id)!.humanValidationUntil === undefined).toBe(human)
  })
})

const item = (id: string, message = id): QueuedPrompt => ({ id, message, queuedAt: "" })

describe("session_queue_deliver", () => {
  const call = async (args: Record<string, unknown>, deliverQueuedBatch = vi.fn()) => {
    let handler!: (input: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>
    const server = {
      tool: (name: string, ...rest: unknown[]) => {
        if (name === "session_queue_deliver") handler = rest.at(-1) as typeof handler
      },
    }
    registerTreeQueueTools({
      server,
      registry: { get: () => ({ id: "s1" }), findByIdOrName: () => ({ id: "s1" }), deliverQueuedBatch },
      registerPaginatedListTool: () => {},
    } as unknown as SessionToolsContext)
    const out = await handler({ sessionId: "s1", ...args })
    return { error: out.isError === true, text: out.content[0]!.text }
  }

  it("takes exactly one of queueId and queueIds, and returns the batch result", async () => {
    const outcome = { delivered: ["q1"], remaining: [], gone: ["q2"], interrupted: true }
    const batch = vi.fn(async () => outcome)
    for (const bad of [{}, { queueId: "q1", queueIds: ["q1"] }]) {
      expect(await call(bad, batch)).toMatchObject({ error: true, text: expect.stringContaining("exactly one") })
    }
    expect(batch).not.toHaveBeenCalled()
    const ok = await call({ queueIds: ["q1", "q2"] }, batch)
    expect(ok.error).toBe(false)
    expect(JSON.parse(ok.text)).toEqual({ ok: true, sessionId: "s1", ...outcome })
  })
})

describe("planQueueBatch / restoreQueueBatch", () => {
  it("keeps an item with its own system prompt, or a command, out of a group but not alone", () => {
    const own = { ...item("s"), system: "preamble" }
    const slash = item("c", "/clear")
    expect(planQueueBatch([item("a"), own, slash], ["a", "s", "c"]).remaining).toEqual([
      { id: "s", reason: "own_system_prompt" },
      { id: "c", reason: "slash_command" },
    ])
    for (const alone of [own, slash, item("big", "x".repeat(QUEUE_BATCH_MAX_CHARS + 1))]) {
      expect(planQueueBatch([alone], [alone.id]).batch).toEqual([alone])
    }
  })

  it("stops at the size bound without letting a later item jump ahead", () => {
    const queue = [item("a"), item("big", "x".repeat(QUEUE_BATCH_MAX_CHARS)), item("c")]
    const plan = planQueueBatch(queue, ["c", "big", "a"])
    expect(plan.batch.map(p => p.id)).toEqual(["a"])
    expect(plan.remaining).toEqual([
      { id: "big", reason: "too_large" },
      { id: "c", reason: "too_large" },
    ])
  })

  it("restores original positions around what stayed and what arrived", () => {
    const [a, b, c, d] = [item("a"), item("b"), item("c"), item("d")]
    expect(restoreQueueBatch([a!, b!, c!], [a!, c!], [b!, d!])).toEqual([a, b, c, d])
  })
})

describe("POST /sessions/:id/queue/deliver", () => {
  const post = async (path: string, body: unknown, registry: Parameters<typeof handleQueueDeliver>[2]) => {
    const req = Object.assign(new PassThrough(), { method: "POST", headers: {} }) as unknown as IncomingMessage
    ;(req as unknown as PassThrough).end(JSON.stringify(body))
    const json = vi.fn()
    expect(await handleQueueDeliver(req, path, registry, json)).toBe(true)
    return json.mock.calls[0]
  }

  it("answers with the batch result, and refuses an empty id list", async () => {
    const outcome = { delivered: ["q1"], remaining: [], gone: [], interrupted: false }
    const registry = { deliverQueuedPrompt: vi.fn(), deliverQueuedBatch: vi.fn(async () => outcome) }
    expect(await post("/sessions/s1/queue/deliver", { ids: ["q1"] }, registry)).toEqual([200, { ok: true, id: "s1", ...outcome }])
    expect(await post("/sessions/s1/queue/deliver", { ids: [] }, registry)).toEqual([400, { error: "ids_required" }])
    expect(registry.deliverQueuedBatch).toHaveBeenCalledTimes(1)
  })

  it("is the same reserved act as delivering one item, no more and no less", () => {
    const one = httpReservedActOf("POST", "/sessions/s1/queue/q1/deliver")
    const many = httpReservedActOf("POST", "/sessions/s1/queue/deliver")
    expect(one?.act).toBe("session_drive")
    expect(many).toBe(one)
  })
})
