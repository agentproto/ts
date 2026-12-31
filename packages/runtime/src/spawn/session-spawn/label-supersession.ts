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
 * | holder                     | spawn owns the label | outcome                               |
 * |----------------------------|----------------------|---------------------------------------|
 * | `running`, busy (mid-turn) | yes or no            | never taken over; turn finishes, label stays, warning says NOT stopped |
 * | `running`, idle            | yes                  | label hands over, warning             |
 * | `running`, idle            | no                   | warning only, label stays             |
 * | `starting`                 | yes                  | label hands over, warning             |
 * | `starting`                 | no                   | warning only, label stays             |
 *
 * The hand-over is what a scheduled wake-up, a handoff or a restart relies on
 * (see `tools/agent-start/handover.ts`). It never stops a session: the holder
 * keeps running, it only loses the label — the same programmatic `label` move
 * the restart path performs (`lifecycle/restart-carry.ts`,
 * `registry.inheritDisplayName`), never the human rename write-path.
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
  /** The label being handed over. */
  label: string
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
    label,
    ...(handsOver ? { handsOverLabelFrom: holder.id } : {}),
  }
}

/** The registry surface a hand-over needs: the programmatic label clear and the operator label. */
export type LabelHandoverRegistry = Pick<SessionsRegistry, "list" | "clearSpawnLabel" | "setOperatorLabel">

/**
 * Report the supersession on `warnings` (and the daemon log) and perform the
 * label hand-over when the rule says so. Returns the decision, so a caller
 * that must DEFER the move (the async worktree branch, until provisioning has
 * actually succeeded) can warn now and hand over later.
 *
 * `warnings` is required; `handOver` defaults to true.
 */
export function reportSupersession(input: {
  registry: LabelHandoverRegistry
  desc: { id: string; label?: string; cwd?: string }
  warnings: string[]
  exclusiveLabelOwner: boolean | undefined
  /** `false` = warn now, move later (once a provisioning settles), so the
   *  wording must not promise a move that may never happen. */
  handOver?: boolean
}): SupersessionDecision | undefined {
  const { registry, desc, warnings, exclusiveLabelOwner, handOver = true } = input
  if (!desc.label) return undefined
  const superseded = supersessionWarning({
    registry, id: desc.id, label: desc.label, cwd: desc.cwd, exclusiveLabelOwner,
  })
  if (!superseded) return undefined
  if (handOver === false && superseded.handsOverLabelFrom !== undefined) {
    // Deferred: say the label WILL move once this spawn is up, not that it did.
    const deferred = superseded.warning
      .replace("(not stopped), so it hands the label over", "(not stopped), and will hand the label over once this start completes")
    superseded.warning = deferred
  }
  warnings.push(superseded.warning)
  console.warn(`[agent_start] ${superseded.warning}`)
  if (handOver) moveLabel(registry, superseded)
  return superseded
}

/**
 * Move the label off the superseded holder — the deferred half of
 * `reportSupersession`, for a caller that only knows provisioning worked
 * later.
 *
 * Separate try/catch per write: a failed label move must not also strand the
 * `operatorLabel`. Both are best-effort — the warning already told the caller.
 */
export function moveLabel(registry: LabelHandoverRegistry, decision: SupersessionDecision | undefined): void {
  const holderId = decision?.handsOverLabelFrom
  if (holderId === undefined) return
  // Re-validate at MOVE time. A deferred move (the async worktree branch can
  // provision for seconds) must not strip the label from a holder that has
  // since started a turn, been renamed, or already handed the label on: the
  // decision was a snapshot, this is the live row.
  const now = registry.list().find(d => d.id === holderId)
  if (now === undefined || now.label !== decision?.label) return
  if (now.status !== "starting" && (now.status !== "running" || now.busy === true)) return
  // Clearing only `operatorLabel` would leave the demoted row matching as a
  // live same-label holder forever, and later spawns would keep reporting it;
  // `clearSpawnLabel` (not `renameSession`) because this is a programmatic
  // move, not a human rename — see `registry.inheritDisplayName` for the same
  // distinction.
  try {
    registry.clearSpawnLabel(holderId)
  } catch {
    // best-effort
  }
  // Only an `operatorLabel` that IS the hand-over label goes with it: one set
  // later by `agent_set_operator_label` for grant addressing is not ours.
  try {
    if (registry.list().find(d => d.id === holderId)?.operatorLabel === decision?.label) {
      registry.setOperatorLabel(holderId, undefined)
    }
  } catch {
    // best-effort
  }
}
