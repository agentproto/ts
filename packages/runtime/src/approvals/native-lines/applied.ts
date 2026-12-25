/**
 * What the native lines of a session were when it started: kept in memory, by session id, so the session's fiche can say what its
 * harness was told, which rules only apply when the harness asks the question, and whether the rules changed since. Filled by the
 * wrapper after every successful start of a Claude Code session it handles, with or without lines; a session that was not started since
 * the daemon booted has nothing here (the fiche then says nothing, never a guess).
 */

import type { NativeLines } from "./calc.js"
import type { Untranslatable, UntranslatableReason } from "../harness-translate/index.js"

export interface AppliedLines {
  /** The harness these lines are for (absent: Claude Code). */
  harness?: string
  /** The `ask` lines the harness was given, in the order they were sent. */
  lines: string[]
  /** The lines the rules called for at the start, whether or not the harness could take them (staleness is read against these). Absent: the same as `lines`. */
  requested?: string[]
  /** Who holds the questions: the rules (the look), the operator's `permissionHold` (everything is held), or nobody (no look at that start). */
  heldBy: "rules" | "operator" | "none"
  /** Rules no line speaks for, as the translator named them. */
  unspelled: Array<Pick<Untranslatable, "ruleId" | "pattern" | "reason" | "onlyIfAsked" | "notify"> & { coveredBy?: string }>
  /** What the adapter said when it wrote the lines itself (OpenCode). */
  adapter?: AdapterLinesReport
  /** What the start knew of the rules: read, unreadable, seal missing, or not computed at all (the computation threw). Only `read` is compared with later. */
  rules: "read" | "unreadable" | "seal-missing" | "not-computed"
  at: string
}

/** What an adapter that writes the lines itself (OpenCode: into its inline config) says of them. */
export interface AdapterLinesReport {
  written: readonly string[]
  keptDeny: readonly string[]
  /** Keys with no line because one layer of the config denies them while the layers read together do not: not refused, and our question is not asked. */
  coveredDeny?: readonly string[]
  unknownKeys: readonly string[]
  agents: readonly string[]
  /** The keys written in each agent's own block; a line may be written there only. */
  agentLines?: Readonly<Record<string, readonly string[]>>
  /** The keys put back in an agent's own block because the agent refused them before our general line. */
  restoredDeny?: Readonly<Record<string, readonly string[]>>
  /** A markdown agent file is present: no question is released under `permissionHold`. */
  releaseHeldBy?: "markdown-agents"
  /** Agents defined or overridden by a markdown file: no block of ours was written for them. */
  agentsNotWritten?: readonly string[]
  limit?: { kind: "config-unreadable"; files: readonly string[] } | { kind: "inline-not-json" } | { kind: "config-order-unknown"; files: readonly string[] } | { kind: "builtin-agent-overridden"; agents: readonly string[]; files: readonly string[] } | { kind: "builtin-agents-unknown"; reason: "version" | "home" | "platform"; version?: string }
}

/** The lines the adapter wrote, and for each other line why not: a rule whose line was not written applies only if the harness asks (unless an operator's `deny` already refuses it there). */
export function appliedFromAdapter(harness: string, lines: NativeLines, heldBy: AppliedLines["heldBy"], report: AdapterLinesReport): AppliedLines {
  const base = appliedFrom(lines, heldBy)
  const written = new Set([...report.written, ...Object.values(report.agentLines ?? {}).flat()])
  const why = (text: string): { reason: UntranslatableReason; onlyIfAsked: boolean } =>
    report.limit?.kind === "config-unreadable" ? { reason: "config_unreadable", onlyIfAsked: true }
    : report.limit?.kind === "inline-not-json" ? { reason: "inline_config_not_json", onlyIfAsked: true }
    : report.limit?.kind === "config-order-unknown" ? { reason: "config_order_unknown", onlyIfAsked: true }
    : report.limit?.kind === "builtin-agent-overridden" ? { reason: "builtin_agent_overridden", onlyIfAsked: true }
    : report.limit?.kind === "builtin-agents-unknown" ? { reason: "builtin_agents_unknown", onlyIfAsked: true }
    : report.keptDeny.includes(text) ? { reason: "kept_by_operator_deny", onlyIfAsked: false }
    : (report.coveredDeny ?? []).includes(text) ? { reason: "layer_deny_covered", onlyIfAsked: true }
    : { reason: "key_not_verified", onlyIfAsked: true }
  const missing = lines.translation.entries.filter(e => !written.has(e.text))
  return {
    ...base,
    harness,
    requested: base.lines,
    lines: base.lines.filter(l => written.has(l)),
    unspelled: [...base.unspelled, ...missing.map(e => ({ ruleId: e.ruleId, pattern: e.text, ...why(e.text), ...(e.from === "notify" ? { notify: true as const } : {}) }))],
    adapter: report,
  }
}

/** What a start with these `lines` recorded: `heldBy` is who ended up holding the questions. */
export function appliedFrom(lines: NativeLines, heldBy: AppliedLines["heldBy"]): AppliedLines {
  return {
    lines: lines.settings?.permissions.ask ?? [],
    heldBy,
    unspelled: lines.translation.untranslatable.map(u => ({ ruleId: u.ruleId, pattern: u.pattern, reason: u.reason, onlyIfAsked: u.onlyIfAsked, ...(u.notify ? { notify: true as const } : {}), ...(u.coveredBy !== undefined ? { coveredBy: u.coveredBy } : {}) })),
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
export const resetAppliedLines = (): void => applied.clear()
