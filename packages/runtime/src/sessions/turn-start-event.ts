/**
 * Emitted on the session bus the moment a session's turn actually starts
 * (the busy flag flips true), whichever route queued it: HTTP, MCP, cron,
 * continuation, or the queue drain after the previous turn. Pairs with
 * `session:turn-end`, which is emitted when the turn ends.
 */
export interface SessionTurnStartEvent {
  type: "session:turn-start"
  sessionId: string
  ts: string
}
