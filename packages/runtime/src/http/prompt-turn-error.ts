import type { SessionErrorDetail } from "../lifecycle/error-detail.js"
import type { SessionDescriptor } from "../sessions/descriptor.js"

export interface PromptTurnError {
  message: string
  detail?: SessionErrorDetail
}

/**
 * Send a prompt, wait for its turn, and say whether that turn ended in an
 * error. An error left by an earlier turn is not reported: only one stamped
 * while this prompt was running counts.
 */
export async function sendAndReadTurnError(
  sessions: { get(id: string): SessionDescriptor | undefined },
  id: string,
  send: () => Promise<unknown>,
): Promise<{ turnError?: PromptTurnError }> {
  const erroredBefore = sessions.get(id)?.lastTurnErroredAt
  await send()
  const session = sessions.get(id)
  if (!session?.lastTurnErrorMessage || !session.lastTurnErroredAt) return {}
  if (session.lastTurnErroredAt === erroredBefore) return {}
  return {
    turnError: {
      message: session.lastTurnErrorMessage,
      ...(session.lastTurnErrorDetail ? { detail: session.lastTurnErrorDetail } : {}),
    },
  }
}
