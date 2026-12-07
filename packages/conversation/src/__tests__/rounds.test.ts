import { describe, expect, it } from "vitest"
import { createMemoryJournal, runRounds } from "../index.js"

describe("rounds", () => {
  it("runs simultaneous rounds, shows each the previous round and stops on a rule", async () => {
    const journal = createMemoryJournal()
    const seen: Record<string, string[]> = {}
    const result = await runRounds({
      participants: ["x", "y"],
      firstRound: 1,
      maxRounds: 5,
      journal,
      respond: async ({ participantId, round, previous }) => {
        seen[`${participantId}${round}`] = previous.map((t) => t.content)
        return { content: `${participantId}-${round}` }
      },
      stop: ({ round }) => round === 2,
    })
    expect(result.stoppedBy).toBe("rule")
    expect(result.rounds).toHaveLength(2)
    expect(seen["x1"]).toEqual([])
    expect(seen["x2"]).toEqual(["x-1", "y-1"])
    expect(journal.turns.filter((t) => t.meta?.kind === "round-end")).toHaveLength(2)
    expect(journal.turns[0]).toMatchObject({ participantId: "x", content: "x-1", meta: { round: 1 } })
  })

  it("drops a participant and keeps going with the others", async () => {
    const result = await runRounds({
      participants: ["x", "y"],
      firstRound: 1,
      maxRounds: 2,
      journal: createMemoryJournal(),
      respond: async ({ participantId, round }) => (participantId === "y" && round === 1 ? { dropped: "gone", class: "timeout" } : { content: "ok" }),
    })
    expect(result.rounds[0]?.dropped).toMatchObject([{ participantId: "y", class: "timeout" }])
    expect(result.rounds[1]?.turns.map((t) => t.participantId)).toEqual(["x"])
    expect(result.active).toEqual(["x"])
  })

  it("replays completed rounds from the journal and discards a round cut short", async () => {
    const journal = createMemoryJournal()
    const ctl = new AbortController()
    const run = (signal?: AbortSignal, onCall?: () => void) =>
      runRounds({
        participants: ["x", "y"],
        firstRound: 1,
        maxRounds: 2,
        journal,
        ...(signal ? { signal } : {}),
        respond: async ({ participantId, round }) => {
          onCall?.()
          if (round === 2 && signal) {
            ctl.abort()
            return { content: "late" }
          }
          return { content: `${participantId}-${round}` }
        },
      })
    const first = await run(ctl.signal)
    expect(first.stoppedBy).toBe("interrupted")
    expect(first.rounds).toHaveLength(1)
    let calls = 0
    const second = await run(undefined, () => calls++)
    expect(calls).toBe(2) // only round 2 re-run, for two participants
    expect(second.rounds.map((r) => r.replayed)).toEqual([true, false])
  })

  it("replays only the turns of the attempt that completed a round", async () => {
    const journal = createMemoryJournal()
    await journal.append({ participantId: "x", content: "stale", meta: { kind: "response", round: 1, attempt: "old" } })
    const input = {
      participants: ["x", "y"],
      firstRound: 1,
      maxRounds: 1,
      journal,
      respond: async ({ participantId }: { participantId: string }) => ({ content: `fresh-${participantId}` }),
    }
    await runRounds(input)
    const again = await runRounds(input)
    expect(again.rounds[0]?.replayed).toBe(true)
    expect(again.rounds[0]?.turns.map((t) => t.content)).toEqual(["fresh-x", "fresh-y"])
  })
})
