/**
 * Regression (#601 part 1): a session can emit `session:awaiting-input` at
 * turn end, then emit a late out-of-turn work event (e.g. background-task
 * noise after the turn settled). The registry must NOT reopen an autonomous
 * turn in that state, because it leaves `busy=true` with no `blockedOn` while
 * callers see awaiting-input and `agent_prompt` rejects "mid-turn".
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  createSessionsRegistry,
  type AgentSessionLike,
  type AgentStreamEvent,
} from "../sessions.js"
import { createSessionEventBus, type SessionEvent } from "../event-bus.js"
import { AUTONOMOUS_REOPEN_HOLD_MS } from "../autonomous-reopen-hold.js"

interface FakeAgent extends AgentSessionLike {
  emit(evt: AgentStreamEvent): void
}

function fakeAgent(turns: AgentStreamEvent[][]): FakeAgent {
  let listener: ((evt: AgentStreamEvent) => void) | undefined
  const sent: unknown[] = []
  return {
    sessionId: "acp-601",
    emit(evt) {
      listener?.(evt)
    },
    async *send(message) {
      const script = turns[sent.length] ?? []
      sent.push(message)
      for (const evt of script) yield evt
      yield { kind: "turn-end", reason: "completed" }
    },
    async cancel() {},
    async close() {},
    onOutOfTurnEvent(l) {
      listener = l
      return () => {
        listener = undefined
      }
    },
  }
}

const sleep = (ms: number) => new Promise(res => setTimeout(res, ms))

describe("out-of-turn event after awaiting-input turn end (#601)", () => {
  let tmp: string
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "sess-601-"))
  })
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true })
  })

  it("does not reopen a phantom busy turn after awaiting-input", async () => {
    const agent = fakeAgent([
      [
        { kind: "text-delta", text: "Need your choice." },
        {
          kind: "agent-prompt",
          request: "permission",
          text: "Proceed?",
          options: ["yes", "no"],
        },
      ],
      [{ kind: "text-delta", text: "ok" }],
    ])
    const bus = createSessionEventBus()
    const events: SessionEvent[] = []
    bus.onAny(ev => events.push(ev))
    const reg = createSessionsRegistry({ persist: false, transcriptDir: tmp, sessionEvents: bus })
    const desc = reg.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: agent,
      adapterSlug: "fake",
      label: "t",
      initialPrompt: "start",
    })

    try {
      // Wait for the initial turn to finish as awaiting-input.
      for (let i = 0; i < 50; i++) {
        const d = reg.get(desc.id)
        if (d && !d.busy && d.awaitingInput) break
        await sleep(10)
      }
      const afterTurn = reg.get(desc.id)
      expect(afterTurn?.busy).toBe(false)
      expect(afterTurn?.awaitingInput).toBe(true)
      expect(events.some(e => e.type === "session:awaiting-input")).toBe(true)

      // Exercise awaiting-input after the temporary hold has expired.
      const afterHold = Date.now() + AUTONOMOUS_REOPEN_HOLD_MS + 1
      const clock = vi.spyOn(Date, "now").mockReturnValue(afterHold)
      try {
        agent.emit({ kind: "text-delta", text: "late stray output" })
      } finally {
        clock.mockRestore()
      }
      await sleep(20)

      const afterLate = reg.get(desc.id)
      expect(afterLate?.busy).toBe(false)
      expect(afterLate?.awaitingInput).toBe(true)
      expect(afterLate?.blockedOn).toBeUndefined()

      // The session must accept a new prompt (answer) instead of rejecting mid-turn.
      await expect(reg.sendPrompt(desc.id, "yes")).resolves.toBeUndefined()
      for (let i = 0; i < 50; i++) {
        const d = reg.get(desc.id)
        if ((d?.turnsCompleted ?? 0) >= 2) break
        await sleep(10)
      }
      expect(reg.get(desc.id)?.busy).toBe(false)
    } finally {
      reg.kill(desc.id)
      reg.shutdown()
    }
  })
})
