/**
 * What the registry recorded about a restart, for a reader that must know
 * whether the replaced session has really stopped (`codex-caller-claim.ts`).
 */

import type { SessionDescriptor } from "./types.js"

type Held = ReadonlyMap<string, { desc: SessionDescriptor }>

/** The registry's rows as recorded, unlike `list()`, which reports a cold row without its pid. Read only. */
export interface RecordedRows {
  readonly hot: readonly SessionDescriptor[]
  readonly cold: readonly SessionDescriptor[]
}

export const recordedRows = (sessions: Held, history: ReadonlyMap<string, SessionDescriptor>): RecordedRows => ({
  hot: Array.from(sessions.values(), (rt) => rt.desc),
  cold: Array.from(history.values()).filter((row) => !sessions.has(row.id)),
})

/** The new row's `restartOf`. Nothing when the replaced row is not held, or something already continued it. */
export const restartLink = (sessions: Held, replaces: string | undefined): { restartOf?: string } => {
  const previous = replaces ? sessions.get(replaces)?.desc : undefined
  return previous && !previous.continuedTo ? { restartOf: previous.id } : {}
}
