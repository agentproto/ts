/**
 * What the native lines of a session were when it started: kept in memory, by session id, so the session's fiche can say what its
 * harness was told, which rules only apply when the harness asks the question, and whether the rules changed since. Filled by the
 * wrapper after every successful start of a Claude Code session it handles, with or without lines; a session that was not started since
 * the daemon booted has nothing here (the fiche then says nothing, never a guess).
 */

import type { NativeLines } from "./calc.js"
import type { Untranslatable } from "../harness-translate/index.js"

export interface AppliedLines {
  /** The `ask` lines the harness was given, in the order they were sent. */
  lines: string[]
  /** Who holds the questions: the rules (the look), the operator's `permissionHold` (everything is held), or nobody (no look at that start). */
  heldBy: "rules" | "operator" | "none"
  /** Rules no line speaks for, as the translator named them. */
  unspelled: Array<Pick<Untranslatable, "ruleId" | "pattern" | "reason" | "onlyIfAsked"> & { coveredBy?: string }>
  /** What the start knew of the rules: read, unreadable, seal missing, or not computed at all (the computation threw). Only `read` is compared with later. */
  rules: "read" | "unreadable" | "seal-missing" | "not-computed"
  at: string
}

/** What a start with these `lines` recorded: `heldBy` is who ended up holding the questions. */
export function appliedFrom(lines: NativeLines, heldBy: AppliedLines["heldBy"]): AppliedLines {
  return {
    lines: lines.settings?.permissions.ask ?? [],
    heldBy,
    unspelled: lines.translation.untranslatable.map(u => ({ ruleId: u.ruleId, pattern: u.pattern, reason: u.reason, onlyIfAsked: u.onlyIfAsked, ...(u.coveredBy !== undefined ? { coveredBy: u.coveredBy } : {}) })),
    rules: lines.problem ?? "read",
    at: new Date().toISOString(),
  }
}

/** A start whose lines could not be computed: no line, no look, so nothing of the rules reaches the harness (the operator's hold, when there is one, still holds). */
export const appliedWithoutLines = (held: boolean): AppliedLines => ({ lines: [], heldBy: held ? "operator" : "none", unspelled: [], rules: "not-computed", at: new Date().toISOString() })

const MAX_KEPT = 2000
const applied = new Map<string, AppliedLines>()

export function recordAppliedLines(sessionId: string, value: AppliedLines): void {
  applied.delete(sessionId)
  applied.set(sessionId, value)
  // Oldest first out: a long-running daemon does not keep every session it ever started.
  if (applied.size > MAX_KEPT) applied.delete(applied.keys().next().value as string)
}

export const appliedLinesOf = (sessionId: string): AppliedLines | undefined => applied.get(sessionId)
export const forgetAppliedLines = (sessionId: string): void => void applied.delete(sessionId)
export const resetAppliedLines = (): void => applied.clear()
