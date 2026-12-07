import type { JournalPort, JournalTurn, JournalTurnInput } from "./types.js"

/** In-memory journal with the append/read shape of a conversation substrate. */
export function createMemoryJournal(initial: readonly JournalTurn[] = []): JournalPort & {
  readonly turns: readonly JournalTurn[]
} {
  const turns: JournalTurn[] = [...initial]
  return {
    kind: "memory",
    get turns() {
      return turns
    },
    async append(input: JournalTurnInput) {
      const turn: JournalTurn = {
        ...input,
        id: `turn-${turns.length + 1}`,
        timestamp: input.timestamp ?? new Date().toISOString(),
      }
      turns.push(turn)
      return turn
    },
    async read(since?: string) {
      if (since === undefined) return [...turns]
      const at = turns.findIndex((t) => t.id === since)
      return at < 0 ? [...turns] : turns.slice(at + 1)
    },
  }
}
