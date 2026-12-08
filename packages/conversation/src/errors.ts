export const CONVERSATION_ERROR_CODES = [
  "invalid-request",
  "unknown-conversation",
  "conversation-stopped",
  "pending-proposal",
  "no-pending-proposal",
  "revision-limit",
  "revision-failed",
  "unknown-participant",
  "speaker-required",
  "not-held",
  "already-held",
  "policy-refused",
  "journal-mismatch",
  "not-resumable",
  "interrupted",
] as const
export type ConversationErrorCode = (typeof CONVERSATION_ERROR_CODES)[number]

/** An error with a stable `code` (CONTRACT.md section 10). */
export class ConversationError extends Error {
  constructor(
    readonly code: ConversationErrorCode,
    message: string
  ) {
    super(message)
    this.name = "ConversationError"
  }
}
