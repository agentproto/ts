/**
 * Human-validation waits and the shared "must not reap" predicate. Split out
 * of `sessions.ts` (runtime freeze): the descriptor field is merged onto
 * `SessionDescriptor` here so the frozen type file keeps its line budget.
 */
import type { SessionDescriptor } from "./contract.js"
import { isAutomatedPromptSource } from "../automation/session-retirement.js"
import { hasSessionWait } from "../automation/idle-reaper.js"
import { UNKNOWN_ORIGIN_SOURCE } from "../messaging/turn-origin.js"

declare module "./descriptor.js" {
  interface SessionDescriptor {
    /** Bounded idle exemption requested by the last assistant turn. */
    humanValidationUntil?: number
  }
}

const WAIT_MARKER = "[awaiting-human-validation]"
const WAIT_MS = 2 * 60 * 60_000

/** A human prompt clears the previous turn's bounded wait. */
export function noteTurnStart(desc: SessionDescriptor, messageTurn: boolean, promptSource?: string): void {
  if (!messageTurn && !isAutomatedPromptSource(promptSource) && promptSource !== UNKNOWN_ORIGIN_SOURCE) delete desc.humanValidationUntil
}

/** The exact end marker grants two hours (never stacked past an active one). */
export function noteTurnEnd(desc: SessionDescriptor, assistantText: string | undefined): void {
  if (assistantText?.trimEnd().endsWith(WAIT_MARKER) && (desc.humanValidationUntil ?? 0) <= Date.now()) {
    desc.humanValidationUntil = Date.now() + WAIT_MS
  }
}

export interface ReapHolds {
  holdsTask?: (desc: SessionDescriptor) => boolean
  holdsApproval?: (id: string) => boolean
  holdsToolJob?: (id: string) => boolean
}

/** A direct guard reap must honor outstanding decisions and task reminders. */
export function sessionMustNotReap(
  desc: SessionDescriptor,
  opts: ReapHolds | undefined,
  busyChildren: number,
): boolean {
  return opts?.holdsTask?.(desc) === true ||
    hasSessionWait(desc, Date.now(), opts?.holdsApproval, busyChildren, opts?.holdsToolJob)
}
