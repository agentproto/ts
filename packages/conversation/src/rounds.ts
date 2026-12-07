/**
 * Bounded simultaneous rounds: N participants answer at the same time, each
 * sees the previous round, a rule decides when to stop. Knows nothing about
 * scores; the journal is a conversation log (`Turn` shape of the AIP-48
 * substrate), written after each complete round and replayed on resume.
 */
import { ConversationError } from "./errors.js"
import type { JournalPort, JournalTurn } from "./types.js"

export type RoundOutput = {
  readonly content: string
  readonly meta?: Readonly<Record<string, unknown>>
}

export type RoundDrop = {
  readonly dropped: string
  readonly class?: string
  readonly meta?: Readonly<Record<string, unknown>>
}

export type RoundContext = {
  readonly participantId: string
  readonly round: number
  /** Participants taking part in this round (those not dropped earlier). */
  readonly active: readonly string[]
  /** Response turns of the previous round (empty for the first round). */
  readonly previous: readonly JournalTurn[]
  /** Every response turn so far, oldest first. */
  readonly history: readonly JournalTurn[]
  /** True when an earlier round was replayed from the journal (sessions are new). */
  readonly resumed: boolean
  readonly signal?: AbortSignal
}

export type RoundRecord = {
  readonly round: number
  readonly turns: readonly JournalTurn[]
  readonly dropped: readonly {
    participantId: string
    reason: string
    class?: string
    meta?: Readonly<Record<string, unknown>>
  }[]
  readonly replayed: boolean
}

export type RoundsInput = {
  readonly participants: readonly string[]
  readonly firstRound: number
  /** Number of rounds at most. */
  readonly maxRounds: number
  readonly respond: (ctx: RoundContext) => Promise<RoundOutput | RoundDrop>
  /** Called after each complete round; return true to stop. */
  readonly stop?: (info: {
    round: number
    turns: readonly JournalTurn[]
    history: readonly JournalTurn[]
    active: readonly string[]
  }) => boolean
  readonly journal: JournalPort
  readonly signal?: AbortSignal
  /** Called with each complete round, live or replayed, before `stop`. */
  readonly onRound?: (record: RoundRecord) => void
  /** Extra meta stamped on every turn of these rounds. */
  readonly meta?: Readonly<Record<string, unknown>>
}

export type RoundsResult = {
  readonly rounds: readonly RoundRecord[]
  readonly active: readonly string[]
  readonly stoppedBy: "rule" | "max-rounds" | "no-participants" | "interrupted"
}

export const ROUND_END = "round-end"
const isDrop = (o: RoundOutput | RoundDrop): o is RoundDrop => "dropped" in o

export async function runRounds(input: RoundsInput): Promise<RoundsResult> {
  const { journal, signal } = input
  const existing = await journal.read()
  // A journal opened by the speaking-turn scheduler is not a rounds journal.
  if (existing.some((t) => t.meta?.kind === "open")) {
    throw new ConversationError("journal-mismatch", "this journal belongs to a `turns` conversation, not to `rounds`")
  }
  const scope = input.meta ?? {}
  const sameScope = (t: JournalTurn) => Object.entries(scope).every(([k, v]) => t.meta?.[k] === v)
  // round number -> the attempt that completed it (the latest round-end wins)
  const completed = new Map<number, unknown>()
  for (const t of existing) {
    if (t.meta?.kind === ROUND_END && sameScope(t)) completed.set(t.meta?.round as number, t.meta?.attempt)
  }
  let active = [...input.participants]
  const history: JournalTurn[] = []
  const rounds: RoundRecord[] = []
  let previous: readonly JournalTurn[] = []
  let resumed = false
  let stoppedBy: RoundsResult["stoppedBy"] = "max-rounds"

  for (let i = 0; i < input.maxRounds; i++) {
    const round = input.firstRound + i
    if (active.length === 0) {
      stoppedBy = "no-participants"
      break
    }
    let record: RoundRecord
    if (completed.has(round)) {
      // Only the turns of the attempt that completed the round: a partial
      // earlier attempt left in the journal is ignored.
      const attempt = completed.get(round)
      const inRound = existing.filter(
        (t) => t.meta?.round === round && sameScope(t) && t.meta?.attempt === attempt
      )
      const turns = inRound.filter((t) => t.meta?.kind === "response")
      const dropped = inRound
        .filter((t) => t.meta?.kind === "drop")
        .map((t) => ({
          participantId: t.participantId,
          reason: String(t.meta?.reason ?? ""),
          ...(t.meta?.class ? { class: String(t.meta.class) } : {}),
          ...(t.meta ? { meta: t.meta } : {}),
        }))
      record = { round, turns, dropped, replayed: true }
      resumed = true
    } else {
      if (signal?.aborted) {
        stoppedBy = "interrupted"
        break
      }
      const settled = await Promise.all(
        active.map(async (participantId) => {
          try {
            const out = await input.respond({
              participantId,
              round,
              active,
              previous,
              history,
              resumed,
              ...(signal ? { signal } : {}),
            })
            return { participantId, out }
          } catch (err) {
            return {
              participantId,
              out: { dropped: err instanceof Error ? err.message : String(err) } as RoundDrop,
            }
          }
        })
      )
      // A round cut short by an abort is discarded whole and replayed on resume.
      if (signal?.aborted) {
        stoppedBy = "interrupted"
        break
      }
      const attempt = globalThis.crypto.randomUUID()
      const turns: JournalTurn[] = []
      const dropped: RoundRecord["dropped"][number][] = []
      for (const { participantId, out } of settled) {
        if (isDrop(out)) {
          const meta = { ...out.meta, ...scope, kind: "drop", round, attempt, reason: out.dropped, ...(out.class ? { class: out.class } : {}) }
          dropped.push({ participantId, reason: out.dropped, ...(out.class ? { class: out.class } : {}), meta })
          await journal.append({ participantId, content: "", meta })
        } else {
          turns.push(
            await journal.append({
              participantId,
              content: out.content,
              meta: { ...out.meta, ...scope, kind: "response", round, attempt },
            })
          )
        }
      }
      await journal.append({
        participantId: "jury",
        content: "",
        meta: { ...scope, kind: ROUND_END, round, attempt, participants: active },
      })
      record = { round, turns, dropped, replayed: false }
    }
    rounds.push(record)
    input.onRound?.(record)
    history.push(...record.turns)
    previous = record.turns
    const gone = new Set(record.dropped.map((d) => d.participantId))
    active = active.filter((p) => !gone.has(p))
    if (active.length === 0) {
      stoppedBy = "no-participants"
      break
    }
    if (input.stop?.({ round, turns: record.turns, history, active })) {
      stoppedBy = "rule"
      break
    }
  }
  return { rounds, active, stoppedBy }
}
