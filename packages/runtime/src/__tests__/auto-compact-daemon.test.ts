/**
 * Autocompact in the daemon: an IDLE session whose context is above the
 * ABSOLUTE token threshold is compacted at the turn boundary, even when
 * the percent ladder would never fire (a 1M-token window at 200k tokens is
 * "20% full", deep inside the warn band).
 *
 * The compaction itself goes through the same `/compact` prompt the
 * `session_compact` verb uses. A short resume prompt follows it ONLY when
 * the session really had WORK IN PROGRESS when it was compacted (a pending
 * tool call, an unanswered prompt, a turn that died), never because the
 * session has a title or a goal: the checkpoint's goal falls back to the
 * title, so a goal-based rule fired on essentially every session and spent
 * a turn to wake an idle agent.
 *
 * The compaction also carries the full transcript path and a reminder that
 * `transcript_search` / `transcript_read` exist: on the compact command
 * itself for a harness whose command takes an argument (claude-code), and
 * as a pending note on the next prompt for the others.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { CONTEXT_CONTINUITY_DEFAULTS } from "../lifecycle/context-continuity.js"
import { sessionTranscriptDir } from "../transcripts/transcript-writer.js"
import {
  createSessionsRegistry,
  type AgentSessionLike,
  type AgentStreamEvent,
  type SessionsRegistry,
} from "../sessions/sessions.js"

interface Harness extends AgentSessionLike {
  prompts: string[]
}

/** A fake harness that reports `used` tokens in a `size`-token window. */
function harness(used: number, size: number, usedAfterCompact = 1_000): Harness {
  let current = used
  const h: Harness = {
    sessionId: "acp-autocompact",
    prompts: [],
    availableModes: [{ id: "compact", name: "Compact" }],
    async *send(message): AsyncIterable<AgentStreamEvent> {
      const text = (Array.isArray(message) ? message : [message])
        .map(b => (typeof b === "string" ? b : ((b as { text?: string } | undefined)?.text ?? "")))
        .join("")
      h.prompts.push(text)
      if (text.startsWith("/compact") || text.startsWith("/compress")) {
        current = usedAfterCompact
      }
      yield { kind: "text-delta", text: "ok" }
      yield { kind: "usage_update", size, used: current }
      yield { kind: "turn-end" }
    },
    async cancel() {},
    async close() {},
  }
  return h
}

describe("autocompact at the turn boundary", () => {
  let tmp: string
  let reg: SessionsRegistry

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "autocompact-"))
    reg = createSessionsRegistry({ persist: false, transcriptDir: tmp })
  })
  afterEach(() => {
    reg.shutdown()
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const spawn = (h: AgentSessionLike, autoCompactAtTokens: number, adapterSlug = "fake", mode: "manual" | "ask" = "manual", autoCompactEnabled?: boolean) =>
    reg.spawnAgent({
      workspaceSlug: "default",
      cwd: tmp,
      agentSession: h,
      adapterSlug,
      contextContinuity: {
        ...CONTEXT_CONTINUITY_DEFAULTS,
        mode,
        autoCompactAtTokens,
        ...(autoCompactEnabled !== undefined ? { autoCompactEnabled } : {}),
      },
    }).id

  it("compacts an idle session above the absolute threshold on a 1M-token window", async () => {
    const h = harness(200_000, 1_000_000)
    const id = spawn(h, 150_000)
    await reg.sendPrompt(id, "do the thing")
    await vi.waitFor(() => expect(h.prompts.some(p => p.startsWith("/compact"))).toBe(true))
    // The percent ladder never fires here: 200k of 1M is 20%.
    expect(reg.get(id)?.status).toBe("running")
  })

  it.each([22_275, 170_000])("rechecks the context question after compaction leaves %i tokens", async used => {
    let finishDiscovery!: () => void
    const discovery = new Promise<void>(resolve => { finishDiscovery = resolve })
    let finishCompaction!: () => void
    const compaction = new Promise<void>(resolve => { finishCompaction = resolve })
    const listHarnessCapabilities = vi.fn(async () => {
      await discovery
      return []
    })
    reg.shutdown()
    reg = createSessionsRegistry({ persist: false, transcriptDir: tmp, listHarnessCapabilities })
    const h = harness(173_752, 258_400, used)
    const send = h.send.bind(h)
    h.send = async function* (message) {
      for await (const event of send(message)) {
        if (event.kind === "usage_update" && h.prompts.at(-1)?.startsWith("/compact")) {
          finishDiscovery()
          await compaction
        }
        yield event
      }
    }
    const id = spawn(h, 150_000, "fake", "ask")
    const firstTurn = reg.sendPrompt(id, "do the thing")
    try {
      await vi.waitFor(() => expect(h.prompts.at(-1)).toMatch(/^\/compact/))
      await firstTurn
      expect(reg.get(id)?.awaitingQuestion).toBeUndefined()
      expect(reg.get(id)?.awaitingInput).toBe(false)
    } finally {
      finishDiscovery()
      finishCompaction()
    }
    await vi.waitFor(() => {
      const session = reg.get(id)
      expect(session?.contextUsed).toBe(used)
      expect(session?.busy).toBe(false)
      if (used === 170_000) {
        expect(session?.awaitingQuestion).toMatchObject({ kind: "context", text: expect.stringContaining("66%") })
        expect(session?.awaitingInput).toBe(true)
      } else {
        expect(session?.awaitingQuestion).toBeUndefined()
        expect(session?.awaitingInput).toBe(false)
      }
    })
  })

  it("reevaluates the context question after a refused auto-compaction", async () => {
    const listHarnessCapabilities = vi.fn(async () => [])
    reg.shutdown()
    reg = createSessionsRegistry({ persist: false, transcriptDir: tmp, listHarnessCapabilities })
    const h = harness(173_752, 258_400)
    const id = spawn(h, 150_000, "fake", "ask")
    const dir = sessionTranscriptDir(id, tmp)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "checkpoints"), "not a directory")

    await reg.sendPrompt(id, "do the thing")
    await vi.waitFor(() =>
      expect(reg.get(id)?.awaitingQuestion).toMatchObject({ kind: "context", text: expect.stringContaining("67%") }),
    )
    expect(reg.get(id)?.awaitingInput).toBe(true)
    expect(h.prompts).toEqual(["do the thing"])
  })

  it.each([false, true])("reconciles late usage while preserving other input waits (%s)", async otherInput => {
    let emitUsage!: (event: AgentStreamEvent) => void
    const h = harness(173_752, 258_400)
    h.onOutOfTurnEvent = listener => {
      emitUsage = listener
      return () => {}
    }
    const id = spawn(h, 250_000, "fake", otherInput ? "manual" : "ask")
    await reg.sendPrompt(id, "do the thing")
    if (otherInput) {
      reg.flagAwaitingInput(id, { awaitingInput: true, reason: "Waiting for user input" })
    } else {
      expect(reg.get(id)?.awaitingQuestion?.kind).toBe("context")
    }

    emitUsage({ kind: "usage_update", size: 0, used: 0 })
    expect(reg.get(id)?.awaitingInput).toBe(true)
    emitUsage({ kind: "usage_update", size: 258_400, used: 245_000 })
    expect(reg.get(id)?.awaitingInput).toBe(true)
    emitUsage({ kind: "usage_update", size: 258_400, used: 22_275 })
    expect(reg.get(id)?.contextUsed).toBe(22_275)
    expect(reg.get(id)?.awaitingQuestion).toBeUndefined()
    expect(reg.get(id)?.awaitingInput).toBe(otherInput)
  })

  it("leaves a session below the threshold alone", async () => {
    const h = harness(10_000, 1_000_000)
    const id = spawn(h, 150_000)
    await reg.sendPrompt(id, "do the thing")
    await new Promise(r => setTimeout(r, 200))
    expect(h.prompts.some(p => p.startsWith("/compact"))).toBe(false)
  })

  it("never sends /compact to a harness that does not advertise compact support", async () => {
    const h = harness(200_000, 1_000_000)
    delete (h as { availableModes?: unknown }).availableModes
    const id = spawn(h, 150_000)
    await reg.sendPrompt(id, "do the thing")
    await new Promise(r => setTimeout(r, 200))
    expect(h.prompts.some(p => p.startsWith("/compact"))).toBe(false)
  })

  /** A harness that advertises compaction the way the real ACP adapters do:
   *  as a slash COMMAND in an `available-commands` update, with only
   *  permission postures in `availableModes` (claude-code's real list). */
  function commandHarness(used: number, size: number, commandName: string): Harness {
    const h = harness(used, size)
    ;(h as { availableModes?: unknown }).availableModes = [
      { id: "default", name: "Manual" },
      { id: "acceptEdits", name: "Accept edits" },
      { id: "plan", name: "Plan" },
      { id: "bypassPermissions", name: "Bypass permissions" },
    ]
    const original = h.send.bind(h)
    let advertised = false
    h.send = async function* (message) {
      if (!advertised) {
        advertised = true
        yield {
          kind: "available-commands",
          commands: [
            { name: "review", description: "Review a diff" },
            { name: commandName, description: "Clear conversation history but keep a summary" },
          ],
        }
      }
      yield* original(message)
    }
    return h
  }

  it("compacts a claude-code session that advertises /compact as a command, not a mode", async () => {
    const h = commandHarness(200_000, 1_000_000, "compact")
    const id = spawn(h, 150_000, "claude-code", "manual", true)
    await reg.sendPrompt(id, "do the thing")
    await vi.waitFor(() => expect(h.prompts.some(p => p.startsWith("/compact"))).toBe(true))
  })

  it("compacts a hermes session that advertises /compress as a command", async () => {
    const h = commandHarness(200_000, 1_000_000, "compress")
    const id = spawn(h, 150_000, "hermes")
    await reg.sendPrompt(id, "do the thing")
    await vi.waitFor(() => expect(h.prompts.some(p => p.startsWith("/compress"))).toBe(true))
  })

  it("does not send /compact when the advertised commands lack the harness's compact command", async () => {
    // hermes compacts with /compress: a `compact` entry in its list is not
    // the command the runtime would send.
    const h = commandHarness(200_000, 1_000_000, "compact")
    const id = spawn(h, 150_000, "hermes")
    await reg.sendPrompt(id, "do the thing")
    await new Promise(r => setTimeout(r, 200))
    expect(h.prompts.some(p => p.startsWith("/compress") || p.startsWith("/compact"))).toBe(false)
  })

  it("idle, nothing in progress: no prompt after compaction", async () => {
    // The session finished its work and went idle: the compaction is the
    // LAST thing this session receives. No resume prompt, no extra turn, no
    // wake-up. The old goal-based rule fired here (the checkpoint goal
    // falls back to the session title), which is exactly the waste this
    // rule exists to avoid.
    const h = harness(200_000, 1_000_000)
    const id = spawn(h, 150_000)
    await reg.sendPrompt(id, "do the thing")
    await vi.waitFor(() => expect(h.prompts.some(p => p.startsWith("/compact"))).toBe(true))
    await new Promise(r => setTimeout(r, 200))
    expect(h.prompts.some(p => p.startsWith("[auto-compact]"))).toBe(false)
    // Only the user's own prompt and the compaction, nothing else.
    expect(h.prompts).toHaveLength(2)
  })

  it("injects a resume prompt when the last turn died on an error", async () => {
    // The session was in the middle of something: its last turn ended on
    // an error, so the compaction dropped live work and the session must
    // be told to carry on.
    const h = harness(200_000, 1_000_000)
    const original = h.send.bind(h)
    h.send = async function* (message) {
      for await (const evt of original(message)) {
        yield evt.kind === "turn-end" ? { ...evt, reason: "error" } : evt
      }
    }
    const id = spawn(h, 150_000)
    await reg.sendPrompt(id, "do the thing")
    await vi.waitFor(() =>
      expect(h.prompts.some(p => p.startsWith("[auto-compact]"))).toBe(true),
    )
    const resume = h.prompts.find(p => p.startsWith("[auto-compact]"))!
    expect(resume).toContain("events.jsonl")
    expect(resume).toContain("transcript_search")
    expect(resume).toContain("transcript_read")
  })

  it("does not resume a session parked on an unanswered question", async () => {
    // The resume prompt would clear the parked question and tell the agent
    // to carry on without the answer it is waiting for. Compaction still
    // happens; the resume prompt does not.
    const h = harness(200_000, 1_000_000)
    let id = ""
    const original = h.send.bind(h)
    h.send = async function* (message) {
      if (id) reg.flagAwaitingInput(id, { awaitingInput: true, reason: "test" })
      yield* original(message)
    }
    id = spawn(h, 150_000)
    await reg.sendPrompt(id, "do the thing")
    await vi.waitFor(() => expect(h.prompts.some(p => p.startsWith("/compact"))).toBe(true))
    await new Promise(r => setTimeout(r, 200))
    expect(h.prompts.some(p => p.startsWith("[auto-compact]"))).toBe(false)
  })

  it("does not resume a session whose last turn was cancelled (a user stop)", async () => {
    const h = harness(200_000, 1_000_000)
    const original = h.send.bind(h)
    h.send = async function* (message) {
      for await (const evt of original(message)) {
        yield evt.kind === "turn-end" ? { ...evt, reason: "cancelled" } : evt
      }
    }
    const id = spawn(h, 150_000)
    await reg.sendPrompt(id, "do the thing")
    await vi.waitFor(() => expect(h.prompts.some(p => p.startsWith("/compact"))).toBe(true))
    await new Promise(r => setTimeout(r, 200))
    expect(h.prompts.some(p => p.startsWith("[auto-compact]"))).toBe(false)
  })

  it("carries the transcript path and the lookup tools on the compact command for claude-code", async () => {
    const h = harness(200_000, 1_000_000)
    const id = spawn(h, 150_000, "claude-code", "manual", true)
    await reg.sendPrompt(id, "do the thing")
    await vi.waitFor(() => expect(h.prompts.some(p => p.startsWith("/compact"))).toBe(true))
    const compact = h.prompts.find(p => p.startsWith("/compact"))!
    expect(compact).toContain("events.jsonl")
    expect(compact).toContain("transcript_search")
    expect(compact).toContain("transcript_read")
  })

  it("prepends the transcript note to the next user prompt on a harness without compact arguments", async () => {
    // No argument-taking compact command here: the pointer to the full
    // transcript rides along with the next prompt the session receives,
    // exactly once, and it never starts a turn of its own. The pointer must
    // reach the session even when no resume prompt was sent.
    const h = harness(200_000, 1_000_000)
    const id = spawn(h, 150_000)
    await reg.sendPrompt(id, "do the thing")
    await vi.waitFor(() => expect(h.prompts.some(p => p.startsWith("/compact"))).toBe(true))
    await new Promise(r => setTimeout(r, 200))
    const countBefore = h.prompts.length
    // The note alone never wakes the session.
    expect(h.prompts).toHaveLength(countBefore)

    await reg.sendPrompt(id, "next question")
    await vi.waitFor(() => expect(h.prompts.length).toBe(countBefore + 1))
    const delivered = h.prompts[countBefore]!
    expect(delivered).toContain("transcript_search")
    expect(delivered).toContain("transcript_read")
    expect(delivered).toContain("events.jsonl")
    expect(delivered).toContain("next question")

    // Consumed once: the next prompt carries no note.
    await reg.sendPrompt(id, "another question")
    await vi.waitFor(() => expect(h.prompts.length).toBe(countBefore + 2))
    expect(h.prompts[countBefore + 1]).not.toContain("transcript_search")
  })

  it("does not compact twice while the first compaction is in flight", async () => {
    let release!: () => void
    const gate = new Promise<void>(r => (release = r))
    let compactCount = 0
    const h: Harness = {
      sessionId: "acp-autocompact-gated",
      prompts: [],
      availableModes: [{ id: "compact", name: "Compact" }],
      async *send(message): AsyncIterable<AgentStreamEvent> {
        const text = (Array.isArray(message) ? message : [message])
          .map(b => (typeof b === "string" ? b : ((b as { text?: string } | undefined)?.text ?? "")))
          .join("")
        h.prompts.push(text)
        if (text.startsWith("/compact")) {
          compactCount += 1
          await gate
        }
        yield { kind: "text-delta", text: "ok" }
        yield { kind: "usage_update", size: 1_000_000, used: 200_000 }
        yield { kind: "turn-end" }
      },
      async cancel() {},
      async close() {},
    }
    const id = spawn(h, 150_000)
    await reg.sendPrompt(id, "do the thing")
    await vi.waitFor(() => expect(compactCount).toBe(1))
    await new Promise(r => setTimeout(r, 200))
    expect(compactCount).toBe(1)
    release()
  })
})
