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
  /** Where the prompt that started the turn came from (`agent:<id>`, `cron`, ...). */
  promptSource?: string
  /** No source recorded for the prompt: usually a person at an interface (HTTP route, CLI, panel), but not a proof of identity (an internal resend without a source looks the same). */
  unattributed?: true
}
