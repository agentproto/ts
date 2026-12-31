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
 * The smallest rule that fits `exclusiveLabel`: a holder that is `running`
 * keeps its label and its turn — nothing here ever stops a session — while a
 * holder still `starting` has not taken a turn yet, so a spawn that OWNS the
 * label (`exclusiveLabel: true`, forwarded as `exclusiveLabelOwner`) takes it
 * over and the successor goes on carrying it. Same shape as the
 * declared-succession release in agent-tools.ts: the label moves with the row
 * that is actually the intent's session.
 *
 * Matched on the descriptor's `label`, NOT `operatorLabel` (what
 * `findLiveLabelHolder` reads): the implicit-dedupe caller passes a `label`
 * and no `exclusiveLabel`, so its rows never get an `operatorLabel` and the
 * exclusive check is blind to them. This one sees the label hint every spawn
 * carries.
 */

import type { SessionsRegistry } from "../../sessions/contract.js"

/**
 * Push the supersession warning onto `warnings` (and the daemon log), and
 * hand the label over when the rule says so. Never stops a session: the
 * `starting` holder's row is left running, it only loses the label.
 */
export function reportSupersession(input: {
  registry: Pick<SessionsRegistry, "list" | "setOperatorLabel">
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
  try {
    registry.setOperatorLabel(superseded.handsOverLabelFrom, undefined)
  } catch {
    // best-effort: the warning above already told the caller
  }
}

/**
 * The warning text when a spawn supersedes a live same-label session, or
 * `undefined` when no live session holds the label. `holder` is the LIVE
 * (running/starting) session other than `id` that carries `label`.
 */
export function supersessionWarning(input: {
  registry: Pick<SessionsRegistry, "list">
  id: string
  label: string
  cwd: string | undefined
  exclusiveLabelOwner: boolean | undefined
}): { warning: string; handsOverLabelFrom?: string } | undefined {
  const { registry, id, label, cwd, exclusiveLabelOwner } = input
  const holder = registry
    .list()
    .find(s => s.id !== id && s.label === label && (s.status === "running" || s.status === "starting"))
  if (!holder) return undefined
  const handsOver = holder.status === "starting" && exclusiveLabelOwner === true
  const whatHappened = handsOver
    ? "It had not taken a turn yet, so it hands the label over"
    : holder.status === "starting"
      ? "It had not taken a turn yet but is NOT stopped (this spawn does not own the label exclusively)"
      : "It is mid-run and was NOT stopped"
  return {
    warning:
      `agent_start: superseded the live session "${holder.id}", which already carried the ` +
      `label "${label}"${holder.cwd === cwd ? ` and cwd ("${cwd}")` : ""}. ` +
      `${whatHappened}; this call returned the new session "${id}" instead.`,
    ...(handsOver ? { handsOverLabelFrom: holder.id } : {}),
  }
}

/** The refusal when another exclusive spawn with this label is already starting. */
export function exclusiveStartingError(): { content: { type: "text"; text: string }[]; isError: true } {
  return { isError: true, content: [{ type: "text", text: "agent_start: label_in_use - an exclusive spawn with this label is already starting." }] }
}
