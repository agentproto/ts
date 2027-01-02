import type { SessionDescriptor } from "./descriptor.js"

/** Write how the last turn ended where a descriptor reader looks for it. */
export function publishTurnOutcome(desc: SessionDescriptor, empty: boolean, reason: string | undefined): void {
  if (empty) desc.lastTurnEmpty = true
  else if (desc.lastTurnEmpty !== undefined) delete desc.lastTurnEmpty
  if (reason !== undefined) desc.lastTurnReason = reason
  else if (desc.lastTurnReason !== undefined) delete desc.lastTurnReason
}
