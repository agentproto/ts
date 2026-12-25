/**
 * What a session says about its native lines when it starts, only when there is something to say: how its rules were known at the start
 * when they were not simply read, and the rules no line can spell, which apply only if the harness asks the question (a `deny` among them is
 * not applied when it does not). The detail is in `session_capabilities` (`nativeLines`).
 */

import type { SessionsRegistry } from "../../sessions/contract.js"
import { appliedLinesOf, type AppliedLines } from "./applied.js"

const NAMED = 3

/** What the start knew of the rules, said from the recorded state, or nothing when they were read. */
export function startState(was: AppliedLines): string | undefined {
  const held = was.heldBy === "operator"
  switch (was.rules) {
    case "read":
      return undefined
    case "unreadable":
    case "seal-missing": {
      const why = was.rules === "unreadable" ? "its rules could not be read" : "the seal of its rules was missing"
      return `${why} at the start: the harness asks about every tool call and the daemon judges each question` + (held ? " (the operator's permissionHold holds them all)" : "")
    }
    case "not-computed":
      return held
        ? "it started without its rules turned into lines: the harness applies none of them, only the operator's permissionHold holds what it asks; a restart computes them again"
        : "it started without its rules: they could not be turned into lines, so the harness applies none of them and the daemon judges nothing through them; a restart computes them again"
  }
}

export function nativeLinesNotes(sessionId: string): string[] {
  const was = appliedLinesOf(sessionId)
  if (was === undefined) return []
  const out: string[] = []
  const asked = was.unspelled.filter(u => u.onlyIfAsked && u.coveredBy === undefined)
  if (asked.length > 0) {
    const names = [...new Set(asked.map(u => u.ruleId))]
    const reasons = [...new Set(asked.map(u => u.reason))]
    const shown = names.slice(0, NAMED).join(", ") + (names.length > NAMED ? `, +${names.length - NAMED} more` : "")
    out.push(
      `native lines: ${names.length} rule(s) (${shown}) cannot be given to the harness as a line and apply only if it asks the question (${reasons.slice(0, NAMED).join(", ")}); ` +
        "a deny among them is not applied when it does not ask" + (asked.some(u => u.notify) ? "; a notify among them leaves no notice then" : "") + (was.heldBy === "operator" ? ", whatever the operator's permissionHold holds of what it asks" : "") + ". Detail: session_capabilities, nativeLines.",
    )
  }
  const state = startState(was)
  if (state !== undefined) out.push(`native lines: ${state}.`)
  return out
}

/** Says the notes once the session's row exists: as a harness warning on its events, and in `into` (the warnings the launch returns), when given. */
export function announceNativeLines(registry: Pick<SessionsRegistry, "emitHarnessWarning">, sessionId: string, label?: string, into?: string[]): void {
  const notes = nativeLinesNotes(sessionId)
  if (notes.length === 0) return
  into?.push(...notes)
  registry.emitHarnessWarning(sessionId, notes, label)
}
