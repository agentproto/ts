/**
 * The fiche of a session's native lines, as `session_capabilities` shows it: what the harness was told at its last start, which rules
 * only apply when the harness asks the question, and whether the rules changed since (`linesStale`). The staleness is read, never stored:
 * the lines the rules call for now are computed again and compared, as sets, with the ones the session started with. Nothing is said
 * about staleness when either side was computed from rules that could not be read.
 */

import { appliedLinesOf, type AppliedLines } from "./applied.js"
import { nativeLinesFor } from "./calc.js"
import { installedNativeLines } from "./installed.js"
import { startState } from "./notes.js"

export interface NativeLinesView {
  /** The `ask` lines the harness was given at the last start of the session. */
  lines: string[]
  /** Who holds the questions the harness asks: the rules (the look), the operator's `permissionHold`, or nobody (no look at that start). */
  heldBy: AppliedLines["heldBy"]
  /** The rules the harness could not be made to ask about AT THE LAST START: they apply only when it asks the question (a `deny` among them is not applied when it does not). Start-time state, not recomputed: a rule written or removed since is not shown here, `linesStale` and the retention flags say that something changed. */
  onlyIfAsked: Array<{ rule: string; reason: string }>
  /** What the session knew of its rules at its start: `read`, or why not (`unreadable`, `seal-missing`, `not-computed`: it started without its lines and without the daemon judging through them). */
  rulesAtStart: AppliedLines["rules"]
  /** The rules changed since the session started: it runs with lines (or a look) that are not the ones the rules call for now. */
  linesStale: boolean
  /** Lines the rules call for now that the harness was not given: a tightening it does not apply before its next start. */
  notYetApplied?: string[]
  /** Lines the harness still has that the rules no longer call for: a loosening, harmless (the daemon judges every question). */
  noLongerNeeded?: string[]
  /** The session started with no look (no line, nothing the rules keep for the daemon) and the rules now call for one, by a line or by a rule only the daemon can judge: the harness does not apply it before its next start. */
  retentionNotYetApplied?: true
  /** The session has a look that no rule needs any more: harmless. */
  retentionNoLongerNeeded?: true
  note?: string
}

const has = (set: ReadonlySet<string>, line: string): boolean => set.has(line)

export async function nativeLinesView(sessionId: string): Promise<{ nativeLines?: NativeLinesView }> {
  const was = appliedLinesOf(sessionId)
  if (was === undefined) return {}
  const started = startState(was)
  const notes: string[] = started !== undefined ? [started] : []
  let notYet: string[] = []
  let noMore: string[] = []
  let retention: "not-yet" | "no-longer" | undefined
  const reader = installedNativeLines()
  let comparable = was.rules === "read" && reader !== undefined
  if (comparable) {
    try {
      const now = await nativeLinesFor(reader!, sessionId)
      if (now.note !== undefined) {
        comparable = false
        notes.push(`${now.note} now: nothing is said about whether its lines are current`)
      } else {
        const thenSet = new Set(was.lines)
        const nowLines = now.settings?.permissions.ask ?? []
        const nowSet = new Set(nowLines)
        notYet = nowLines.filter(l => !has(thenSet, l))
        noMore = was.lines.filter(l => !has(nowSet, l))
        // A look is given when there is a line or a rule only the daemon judges; the operator's hold covers everything already.
        if (was.heldBy !== "operator") {
          const looksNow = nowLines.length > 0 || now.retained
          if (looksNow && was.heldBy === "none") retention = "not-yet"
          if (!looksNow && was.heldBy === "rules") retention = "no-longer"
        }
      }
    } catch {
      comparable = false
      notes.push("the rules cannot be read now: nothing is said about whether its lines are current")
    }
  } else if (was.rules !== "read") {
    notes.push("nothing is said about whether its lines are current")
  } else {
    // Its rules were read at the start but nothing can read them now: the same note as when they cannot be read.
    notes.push("the rules cannot be read now: nothing is said about whether its lines are current")
  }
  const onlyIfAsked = was.unspelled.filter(u => u.onlyIfAsked && u.coveredBy === undefined).map(u => ({ rule: u.ruleId, reason: u.reason }))
  const linesStale = notYet.length > 0 || noMore.length > 0 || retention !== undefined
  // A session the rules never touched, and still do not, has nothing to say.
  if (was.lines.length === 0 && was.heldBy !== "rules" && onlyIfAsked.length === 0 && notes.length === 0 && !linesStale) return {}
  return {
    nativeLines: {
      lines: was.lines,
      heldBy: was.heldBy,
      rulesAtStart: was.rules,
      onlyIfAsked,
      linesStale,
      ...(notYet.length > 0 ? { notYetApplied: notYet } : {}),
      ...(noMore.length > 0 ? { noLongerNeeded: noMore } : {}),
      ...(retention === "not-yet" ? { retentionNotYetApplied: true as const } : {}),
      ...(retention === "no-longer" ? { retentionNoLongerNeeded: true as const } : {}),
      ...(notes.length > 0 ? { note: notes.join("; ") } : {}),
    },
  }
}
