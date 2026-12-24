/**
 * Which stopped conversations an approval's answer may bring back.
 *
 * `isRetired` only covers deliberate ends. A conversation the daemon stopped on purpose for a limit
 * or a policy (a spent budget, a full context window, a policy cleanup, a vanished sandbox, a parent
 * that left) says "no new prompts" in its own way: an answer must not resurrect it. Only an
 * automatic stop that leaves the conversation intact, or no reason at all, is revived.
 */

/** End reasons that leave a conversation worth resuming. Everything else is left stopped. */
export const REVIVABLE_END_REASONS: ReadonlySet<string> = new Set(["daemon-restart", "crashed", "idle-reaped"])

export const hasRevivableEnd = (desc: { endedReason?: string }): boolean =>
  desc.endedReason === undefined || REVIVABLE_END_REASONS.has(desc.endedReason)
