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
  /** Diagnostic sink. Default: `console.warn`. */
  log?: (line: string) => void
}

const MAX_LOGGED_ERROR_CHARS = 200

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** Never throws: a throw would make the durable reaction retry the pass instead of recording `board:failed`. */
export function createBoardClerkRunner(opts: BoardClerkRunnerOptions): (input: ClerkPassInput) => BoardClerkPassResult {
  const readTurns = opts.readTurns ?? readRecentTurnsSync
  const log = opts.log ?? ((line: string): void => console.warn(line))
  return input => {
    const refuse = (error: string): BoardClerkPassResult => {
      log(`[clerk-board] pass for ${input.sessionId}: ${error.slice(0, MAX_LOGGED_ERROR_CHARS)}`)
      return { boardId: "", created: 0, skipped: 0, deferred: 0, items: [], errors: [error] }
    }
    // The getter reads a `const` the gateway builds after the clerk: read too early, it throws.
    let ledger: BoardClerkLedger | undefined
    try {
      ledger = opts.ledger()
    } catch (err) {
      return refuse(`the task ledger is not available: ${messageOf(err)}`)
    }
    if (!ledger) return refuse("the task ledger is not available")
    const eventsPath = opts.sessions.get(input.sessionId)?.eventsPath
    if (!eventsPath) return refuse(`session ${input.sessionId} has no transcript to read`)
    let turns: BoardClerkTurn[]
    try {
      turns = readTurns(eventsPath)
    } catch (err) {
      return refuse(`the transcript could not be read: ${messageOf(err)}`)
    }
    const result = runBoardClerkPass({ sessionId: input.sessionId, turns, config: input.config, ledger })
    // Counts and the first ledger error only: never the sentences the agent wrote.
    if (result.errors.length > 0) {
      log(`[clerk-board] pass for ${input.sessionId}: ${result.errors.length} error(s), ${result.created} written; first: ${result.errors[0]!.slice(0, MAX_LOGGED_ERROR_CHARS)}`)
    }
    return result
  }
}
