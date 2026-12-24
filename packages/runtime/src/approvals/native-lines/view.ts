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
  /** OpenCode: what its adapter did with the lines, said plainly (a limit hides a rule's line; an operator's `deny` is kept). */
  adapter?: { keptByOperatorDeny: string[]; /** No line was written because a config layer denies the tool and a stronger one does not: the tool is NOT refused by that, and OpenCode's question is not asked. */ notAskedLayerDeny: string[]; agentsTouched: string[]; /** Keys an agent refused before our general line, written back in its own block. */ restoredInAgents: Record<string, string[]>; /** Agents a markdown file defines: no block of ours. */ agentsNotWritten: string[]; /** Present when a markdown agent file keeps every question held under `permissionHold`: its own questions are not read. */ releaseHeldByMarkdownAgents?: true; /** Lines written in an agent's own block and not in the config-level one. */ onlyInAgentBlocks: string[]; limit?: string; notRead: string[] }
  note?: string
}

/** What the OpenCode adapter does not read when it writes the lines: said for every session that has lines, with or without a limit. */
const OPENCODE_NOT_READ = ["agents defined as markdown files", "a tool or plugin that adds its own permissions"]

const limitText = (a: NonNullable<AppliedLines["adapter"]>): string | undefined =>
  a.limit === undefined ? undefined
  : a.limit.kind === "config-unreadable" ? `no line was written: an OpenCode config file could not be read as strict JSON (a comment or a trailing comma?): ${a.limit.files.join(", ")}; the rules apply only when OpenCode asks`
  : a.limit.kind === "config-order-unknown" ? `no line was written: several global OpenCode config files carry a permission for these tools and OpenCode's order between them could not be established: ${a.limit.files.join(", ")}; the rules apply only when OpenCode asks`
  : a.limit.kind === "builtin-agent-overridden" ? `no line was written: a markdown file defines a built-in OpenCode agent (${a.limit.agents.join(", ")}: ${a.limit.files.join(", ")}) that refuses a tool our line would soften, and its block is not ours to write; the rules apply only when OpenCode asks`
  : a.limit.kind === "builtin-agents-unknown" ? `no line was written: the built-in agents of this OpenCode are only known for the version measured (${a.limit.reason === "version" ? `this one is ${a.limit.version ?? "not pinned"}` : `the ${a.limit.reason} could not be established`}), and a general line would soften what they refuse; the rules apply only when OpenCode asks`
  : "no line was written: the inline OpenCode config is not a JSON object"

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
      const now = await nativeLinesFor(reader!, sessionId, undefined, was.harness)
      if (now.note !== undefined) {
        comparable = false
        notes.push(`${now.note} now: nothing is said about whether its lines are current`)
      } else {
        const asked = was.requested ?? was.lines
        const thenSet = new Set(asked)
        const nowLines = now.settings?.permissions.ask ?? []
        const nowSet = new Set(nowLines)
        notYet = nowLines.filter(l => !has(thenSet, l))
        noMore = asked.filter(l => !has(nowSet, l))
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
  if (was.lines.length === 0 && was.heldBy !== "rules" && onlyIfAsked.length === 0 && notes.length === 0 && !linesStale && was.adapter === undefined) return {}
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
      ...(was.adapter !== undefined
        ? { adapter: { keptByOperatorDeny: [...was.adapter.keptDeny], notAskedLayerDeny: [...(was.adapter.coveredDeny ?? [])], agentsTouched: [...was.adapter.agents], restoredInAgents: Object.fromEntries(Object.entries(was.adapter.restoredDeny ?? {}).map(([k, v]) => [k, [...v]])), agentsNotWritten: [...(was.adapter.agentsNotWritten ?? [])], ...(was.adapter.releaseHeldBy === "markdown-agents" ? { releaseHeldByMarkdownAgents: true as const } : {}), onlyInAgentBlocks: [...new Set(Object.values(was.adapter.agentLines ?? {}).flat())].filter(k => !was.adapter!.written.includes(k)), ...(limitText(was.adapter) !== undefined ? { limit: limitText(was.adapter)! } : {}), notRead: OPENCODE_NOT_READ } }
        : {}),
      ...(notes.length > 0 ? { note: notes.join("; ") } : {}),
    },
  }
}
