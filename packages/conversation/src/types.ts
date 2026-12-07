export const PROTOCOL_VERSION = 1

export const EXPOSURES = ["local", "first-party", "third-party"] as const
export type Exposure = (typeof EXPOSURES)[number]

/** Why a participant left a conversation (one list shared by `rounds` and `turns`). */
export const DROP_CLASSES = [
  "spawn",
  "empty",
  "timeout",
  "invalid-json",
  "schema",
  "unreadable",
  "policy",
] as const
export type DropClass = (typeof DROP_CLASSES)[number]

// ── Journal (shape of the AIP-48 conversation substrate) ──

export type JournalTurn = {
  readonly id: string
  readonly participantId: string
  readonly content: string
  readonly timestamp: string
  readonly meta?: Readonly<Record<string, unknown>>
}

export type JournalTurnInput = Omit<JournalTurn, "id" | "timestamp"> & { readonly timestamp?: string }

export interface JournalPort {
  readonly kind: string
  /** Where the journal lives, when it has a location worth reporting. */
  readonly location?: string
  append(turn: JournalTurnInput): Promise<JournalTurn>
  read(since?: string): Promise<readonly JournalTurn[]>
}
