/**
 * Short window after a turn ends in awaiting-input during which straggler
 * out-of-turn work events must not reopen an "autonomous" turn.
 *
 * A late adapter emission would otherwise set `busy=true` with no
 * `blockedOn` after turn-end/awaiting-input was already emitted, so callers
 * see awaiting-input while `agent_prompt` rejects as "mid-turn".
 *
 * Ordinary completed turns are deliberately NOT held: the agent may
 * legitimately self-wake right after one (e.g. a background-task
 * notification cycle), and the `awaitingInput` guard alone covers the
 * reported phantom-busy case. An abnormal turn end is not held either; it
 * leaves the session running and the next prompt resets the state.
 */
export const AUTONOMOUS_REOPEN_HOLD_MS = 5_000

/** Per-session reopen hold, keyed by session id. */
export class AutonomousReopenHold {
  private readonly until = new Map<string, number>()

  /** Hold reopen for the session after an awaiting-input turn end. */
  hold(sessionId: string): void {
    this.until.set(sessionId, Date.now() + AUTONOMOUS_REOPEN_HOLD_MS)
  }

  /** Whether the session may open an autonomous turn right now. */
  open(sessionId: string): boolean {
    return (this.until.get(sessionId) ?? 0) <= Date.now()
  }

  /** Drop the session's hold (its agent process is going away). */
  clear(sessionId: string): void {
    this.until.delete(sessionId)
  }
}
