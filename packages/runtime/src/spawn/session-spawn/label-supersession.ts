/**
 * Label supersession, reported at spawn time (#3648).
 *
 * A `label` is the caller's "this is the one session for this intent". When a
 * spawn lands while a LIVE session already carries that label, the call has
 * replaced that session's identity — in the reported case the caller even
 * believed it was restarting it — and it used to happen in silence.
 *
 * The spawn is still allowed (a legitimate parallel run, `dedupe: false`, a
 * differently-resolved adapter/cwd key), but the response now says what it
 * did, naming the superseded id.
 *
 * The rule, on the holder's own axis:
 *
 * | holder    | spawn owns the label | outcome                                 |
 * |-----------|----------------------|-----------------------------------------|
 * | `running`, busy (mid-turn) | yes or no | never taken over; turn finishes, label stays, warning says NOT stopped |
 * | `running`, idle (between turns) | yes | label hands over (the restart/recycle case), warning |
 * | `running`, idle | no  | warning only, label stays                       |
 * | `starting` | yes                  | label hands over, warning                       |
 * | `starting` | no                   | warning only, label stays                       |
 *
 * The hand-over is what a scheduled wake-up, a handoff or a restart relies on
 * (see `tools/agent-start/handover.ts`). It never stops a session: the holder
 * keeps running, it only loses the label, with the same `label` move the
 * restart path already performs (`lifecycle/restart-carry.ts`,
 * `registry.inheritDisplayName`).
 *
 * Matched on the descriptor's `label`, NOT `operatorLabel` (what
 * `findLiveLabelHolder` reads): the implicit-dedupe caller passes a `label`
 * and no `exclusiveLabel`, so its rows never get an `operatorLabel` and the
 * exclusive check is blind to them. This one sees the label hint every spawn
 * carries.
 */

import type { SessionsRegistry } from "../../sessions/contract.js"

/** What `supersessionWarning` decided about the live holder, if any. */
export interface SupersessionDecision {
  warning: string
  /** The holder that hands the label over (present only when `handsOver`). */
  handsOverLabelFrom?: string
}

/**
 * Decide whether a live same-label holder sits beside this spawn, and what
 * the response must say. Pure read: nothing here mutates the holder.
 */
export function supersessionWarning(input: {
  registry: Pick<SessionsRegistry, "list">
  id: string
  label: string
  cwd: string | undefined
  exclusiveLabelOwner: boolean | undefined
}): SupersessionDecision | undefined {
  const { registry, id, label, cwd, exclusiveLabelOwner } = input
  const holder = registry
    .list()
    .find(s => s.id !== id && s.label === label && (s.status === "running" || s.status === "starting"))
  if (!holder) return undefined
  // `running` is two holders in one status: BUSY (a turn is in flight —
  // `descriptor.busy`, the persisted mirror of the runtime flag) and IDLE
  // (between turns). A busy holder is never taken over: its turn is left to
  // finish, it keeps the label, the caller is only told. An idle holder is
  // the one a scheduled wake-up / restart recycles, so a spawn that OWNS the
  // label takes it over. `busy` is stamped from the runtime flag
  // (descriptor.ts) and is absent unless a turn has run, so only an explicit
  // `true` means mid-turn.
  const midTurn = holder.status === "running" && holder.busy === true
  const owns = exclusiveLabelOwner === true
  const handsOver = owns && (holder.status === "starting" || !midTurn)
  const why =
    holder.status === "starting" ? "It had not taken a turn yet" : midTurn ? "It is mid-turn" : "It is idle between turns"
  const whatHappened = handsOver
    ? `${why} (not stopped), so it hands the label over`
    : `${why} and was NOT stopped${owns ? "" : " (this spawn does not own the label exclusively)"}; the label stays its own`
  return {
    warning:
      `agent_start: superseded the live session "${holder.id}", which already carried the ` +
      `label "${label}"${holder.cwd === cwd ? ` and cwd ("${cwd}")` : ""}. ` +
      `${whatHappened}; this call returned the new session "${id}" instead.`,
    ...(handsOver ? { handsOverLabelFrom: holder.id } : {}),
  }
}

/** The registry surface a hand-over needs: `renameSession` (the `label` move the restart path uses) and the operator label. */
export type LabelHandoverRegistry = Pick<SessionsRegistry, "list" | "renameSession" | "setOperatorLabel">

/**
 * Report the supersession on `warnings` (and the daemon log) and perform the
 * label hand-over when the rule says so. Called on EVERY spawn path that
 * returns a descriptor — the async worktree one included, which never reaches
 * the sync tail.
 */
export function reportSupersession(input: {
  registry: LabelHandoverRegistry
  desc: { id: string; label?: string; cwd?: string }
  warnings: string[]
  exclusiveLabelOwner: boolean | undefined
}): void {
  const { registry, desc, warnings, exclusiveLabelOwner } = input
  if (!desc.label) return
  const superseded = supersessionWarning({
    registry, id: desc.id, label: desc.label, cwd: desc.cwd, exclusiveLabelOwner,
  })
  if (!superseded) return
  warnings.push(superseded.warning)
  console.warn(`[agent_start] ${superseded.warning}`)
  if (superseded.handsOverLabelFrom === undefined) return
  // The label moves to the row that IS the intent's session — the same move
  // the restart path makes (`inheritDisplayName`). Clearing only
  // `operatorLabel` would leave the demoted row matching as a live same-label
  // holder forever, and later spawns would keep reporting it. Best-effort:
  // the warning above already told the caller.
  try {
    registry.renameSession(superseded.handsOverLabelFrom, { label: null })
    registry.setOperatorLabel(superseded.handsOverLabelFrom, undefined)
  } catch {
    // best-effort
  }
}
