/**
 * Who a stored session id means LATER, once that session is gone: its live
 * successor in the same lineage, else the live session of the same NAMED
 * AGENT. Shared by the cron create/update path (which records the agent name
 * instead of a bare id), the fire path and the job's owner.
 *
 * A named agent is the daemon's agent identity (`agentIdentityOf`: the
 * operator-assigned label of a root session) that has also outlived one
 * session: one of its rows is permanent (`keepAlive`) or is linked to another
 * by a restart / continuation / declared succession. A label alone proves
 * nothing (throwaway executors share one), so an id of any other session is
 * kept exactly as given.
 */

import { agentIdentityOf } from "../agent-identity.js"
import { isRetired } from "../automation/session-retirement.js"
import type { CronAction } from "../automation/cron-action.js"
import type { SessionDescriptor, SessionsRegistry } from "../sessions/contract.js"

type Rows = Pick<SessionsRegistry, "get" | "list">

export const isLiveTarget = (desc: SessionDescriptor | undefined): desc is SessionDescriptor =>
  !!desc && !isRetired(desc) && (desc.status === "running" || desc.status === "starting")

const namesOf = (desc: SessionDescriptor): string[] =>
  [desc.label, desc.operatorLabel].flatMap(v => (v?.trim() ? [v.trim().toLowerCase()] : []))

const identityRows = (registry: Rows, identity: string): SessionDescriptor[] =>
  typeof registry.list === "function"
    ? registry.list({ includeArchived: true, includeCold: true }).filter(d => agentIdentityOf(d) === identity)
    : []

/**
 * End of `id`'s succession chain: `continuedTo`, and for a row that is not
 * live also its declared successor (`succeededBy`: `agent_start.succeeds`, a
 * relaunch under the same name). The declared hop needs a shared label, so
 * that adopting a dead child's sub-sessions never hands its reminders to the
 * adopter.
 */
export function resolveTargetSuccessor(registry: Pick<Rows, "get">, id: string): string | undefined {
  let current = id
  const seen = new Set([id])
  for (;;) {
    const row = registry.get(current)
    if (!row) break
    let next = row.continuedTo
    if (!next && row.status !== "running" && row.status !== "starting" && row.succeededBy) {
      const heir = registry.get(row.succeededBy)
      const names = namesOf(row)
      if (heir && namesOf(heir).some(n => names.includes(n))) next = row.succeededBy
    }
    if (!next || seen.has(next) || !registry.get(next)) break
    seen.add(next)
    current = next
  }
  return current === id ? undefined : current
}

/** The name to remember instead of `desc.id`, or undefined when `desc` is not a named agent. */
export function namedAgentOf(registry: Rows, desc: SessionDescriptor): string | undefined {
  const identity = agentIdentityOf(desc)
  if (identity === undefined) return undefined
  const durable = [desc, ...identityRows(registry, identity)].some(
    d => d.keepAlive || d.succeeds || d.succeededBy || d.continuedFrom || d.continuedTo,
  )
  return durable ? desc.operatorLabel!.trim() : undefined
}

/** The live sessions holding agent identity `name`, newest first. */
export function liveHoldersOf(registry: Rows, name: string): SessionDescriptor[] {
  return identityRows(registry, name.trim().toLowerCase())
    .filter(isLiveTarget)
    .sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? "") || b.id.localeCompare(a.id))
}

/** The live session that stands for the gone session `desc`: its successor,
 *  else the only live holder of its agent name. Never a guess between two. */
export function liveHeirOf(registry: Rows, desc: SessionDescriptor): SessionDescriptor | undefined {
  const successorId = resolveTargetSuccessor(registry, desc.id)
  const successor = successorId ? registry.get(successorId) : undefined
  if (isLiveTarget(successor)) return successor
  const name = namedAgentOf(registry, desc)
  const holders = name ? liveHoldersOf(registry, name) : []
  return holders.length === 1 ? holders[0] : undefined
}

/**
 * The action a job should store: a `prompt-session` naming the id of a named
 * agent becomes that agent's label, with the id kept as a trace
 * (`fromSessionId`). Left alone when two live sessions hold the name.
 */
export function nameCronTarget(action: CronAction, registry: Rows): CronAction {
  if (action.kind !== "prompt-session" || !action.sessionId) return action
  const desc = registry.get(action.sessionId)
  const name = desc ? namedAgentOf(registry, desc) : undefined
  if (!name || liveHoldersOf(registry, name).length > 1) return action
  return { kind: "prompt-session", agent: name, fromSessionId: action.sessionId, prompt: action.prompt }
}

/** One line saying which target a job kept, for the create / update answers. */
export function describeCronTarget(action: CronAction): string | undefined {
  if (action.kind !== "prompt-session") return undefined
  if (!action.agent) {
    return `session ${action.sessionId} (that session and its successors; use agent:<label> to follow an agent)`
  }
  return action.fromSessionId
    ? `agent '${action.agent}' (recorded instead of session ${action.fromSessionId}, so the job follows the agent)`
    : `agent '${action.agent}'`
}
