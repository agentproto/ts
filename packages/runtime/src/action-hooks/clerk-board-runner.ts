/**
 * The runtime side of the clerk's BOARD arm: it reads the session's last
 * turns and hands them, with the daemon's task ledger, to the pass that
 * `@agentproto/clerk` provides. The package imports nothing from the
 * runtime; the task ledger satisfies its `BoardClerkLedger` structurally.
 *
 * A replayed pass (the durable reaction retries a pass that threw) writes
 * nothing twice: the pass diffs against the board and keys each write.
 */

import { runBoardClerkPass, type BoardClerkLedger, type BoardClerkPassResult, type BoardClerkTurn, type ClerkPassInput } from "@agentproto/clerk"

import { readRecentTurnsSync } from "../sessions/evidence.js"
import type { SessionDescriptor } from "../sessions/types.js"

export interface BoardClerkRunnerOptions {
  sessions: { get(id: string): SessionDescriptor | undefined }
  /** The task ledger, read per pass (the gateway builds it after the clerk). */
  ledger: () => BoardClerkLedger | undefined
  /** Reads a transcript tail. Injectable for tests. */
  readTurns?: (eventsPath: string) => BoardClerkTurn[]
}

export function createBoardClerkRunner(opts: BoardClerkRunnerOptions): (input: ClerkPassInput) => BoardClerkPassResult {
  const readTurns = opts.readTurns ?? readRecentTurnsSync
  return input => {
    const empty = (error: string): BoardClerkPassResult => ({ boardId: "", created: 0, skipped: 0, items: [], errors: [error] })
    const ledger = opts.ledger()
    if (!ledger) return empty("the task ledger is not available")
    const eventsPath = opts.sessions.get(input.sessionId)?.eventsPath
    if (!eventsPath) return empty(`session ${input.sessionId} has no transcript to read`)
    return runBoardClerkPass({ sessionId: input.sessionId, turns: readTurns(eventsPath), config: input.config, ledger })
  }
}
