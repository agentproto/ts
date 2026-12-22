/**
 * follow-turn-memory: what a follower was told about a session's last turn.
 */

import { describe, expect, it } from "vitest"

import type { TriageEvent } from "../follow-triage.js"
import { createFollowTurnMemory, supersededByNewTurn } from "../follow-turn-memory.js"

const T0 = Date.parse("2026-10-05T00:00:00.000Z")
const at = (offsetMs: number): string => new Date(T0 + offsetMs).toISOString()
const exit = (sessionId: string, ts: string, follower = "chief"): TriageEvent => ({
  follower,
  sessionId,
  ts,
  event: "exited",
  reason: "idle-reaped",
})
const turnEnd = (sessionId: string, ts: string) => ({ sessionId, ts, event: "turn-end" })

describe("follow-turn-memory", () => {
  it("answers false until a turn-end went through the follower's follow", () => {
    const memory = createFollowTurnMemory()
    expect(memory.toldLastTurn(exit("w", at(10)), [])).toBe(false)
    memory.noteTold("chief", [turnEnd("w", at(0))])
    expect(memory.toldLastTurn(exit("w", at(10)), [])).toBe(true)
    // Another follower, another session: still unknown.
    expect(memory.toldLastTurn(exit("w", at(10), "other"), [])).toBe(false)
    expect(memory.toldLastTurn(exit("x", at(10)), [])).toBe(false)
  })

  it("only remembers turn-end entries", () => {
    const memory = createFollowTurnMemory()
    memory.noteTold("chief", [
      { sessionId: "w", ts: at(0), event: "awaiting-input" },
      { sessionId: "w", ts: at(0), event: "pr-opened" },
      { sessionId: "w", ts: "not a date", event: "turn-end" },
    ])
    expect(memory.toldLastTurn(exit("w", at(10)), [])).toBe(false)
  })

  it("counts a turn-end of the same batch, but not one dated after the exit", () => {
    const memory = createFollowTurnMemory()
    expect(memory.toldLastTurn(exit("w", at(10)), [turnEnd("w", at(0))])).toBe(true)
    expect(memory.toldLastTurn(exit("w", at(10)), [turnEnd("w", at(10))])).toBe(true)
    expect(memory.toldLastTurn(exit("w", at(10)), [turnEnd("w", at(20))])).toBe(false)
    expect(memory.toldLastTurn(exit("w", at(10)), [turnEnd("other", at(0))])).toBe(false)
  })

  it("forgets what the follower knew once the session starts a new turn", () => {
    const memory = createFollowTurnMemory()
    memory.noteTurnStart("w", at(-100))
    memory.noteTold("chief", [turnEnd("w", at(0))])
    expect(memory.toldLastTurn(exit("w", at(50)), [])).toBe(true)
    memory.noteTurnStart("w", at(20))
    expect(memory.toldLastTurn(exit("w", at(50)), [])).toBe(false)
    // The follower hears about that new turn: it is up to date again.
    memory.noteTold("chief", [turnEnd("w", at(30))])
    expect(memory.toldLastTurn(exit("w", at(50)), [])).toBe(true)
  })

  it("treats a turn start in the same millisecond as the turn-end as a new turn", () => {
    const memory = createFollowTurnMemory()
    memory.noteTold("chief", [turnEnd("w", at(0))])
    memory.noteTurnStart("w", at(0))
    expect(memory.toldLastTurn(exit("w", at(50)), [])).toBe(false)
  })

  it("is bounded: the oldest record is evicted first", () => {
    const memory = createFollowTurnMemory(2)
    memory.noteTold("chief", [turnEnd("a", at(0)), turnEnd("b", at(0)), turnEnd("c", at(0))])
    expect(memory.toldLastTurn(exit("a", at(10)), [])).toBe(false)
    expect(memory.toldLastTurn(exit("b", at(10)), [])).toBe(true)
    expect(memory.toldLastTurn(exit("c", at(10)), [])).toBe(true)
    memory.clear()
    expect(memory.toldLastTurn(exit("c", at(10)), [])).toBe(false)
  })

  it("keeps the superseded-by-new-turn fact: a later turn-end in the batch, or a busy session", () => {
    const ev: TriageEvent = { follower: "chief", sessionId: "w", ts: at(0), event: "turn-end" }
    expect(supersededByNewTurn(ev, [turnEnd("w", at(0))], false)).toBe(false)
    expect(supersededByNewTurn(ev, [turnEnd("w", at(5))], false)).toBe(true)
    expect(supersededByNewTurn(ev, [turnEnd("other", at(5))], false)).toBe(false)
    expect(supersededByNewTurn(ev, [], true)).toBe(true)
  })
})
