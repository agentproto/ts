/**
 * The read side of the rules: who a session is for them, and the explanation
 * `permissions_explain` shows. Nothing here changes a call or writes a file.
 */

import { attestedIdentityOf, type IdentityRow } from "../../sessions/attested-identity.js"
import { shownCommand } from "../reading-text.js"
import { resolvePolicy, type PolicyInput } from "./resolve.js"
import type { AgentIdentity, PolicyCall, PolicyResolution, RulesInput } from "./types.js"

export interface IdentityRowWithParent extends IdentityRow {
  parentSessionId?: string | undefined
  /** The session the daemon attested started this one, kept apart from the lineage hint. */
  launchedBySessionId?: string | undefined
}

export const MAX_LAUNCHER_DEPTH = 16

/**
 * The ids of a session's launchers, nearest first, with whether the chain was cut short (too deep, or a cycle).
 * A session has up to two: its `parentSessionId` (lineage, which a detached or re-attached spawn can lose) and the
 * `launchedBySessionId` the daemon attested at spawn. The walk takes both, parent first, each id once, breadth first, so the
 * order is stable. The one walk both the rules and the inherited tool refusals use, so they cannot disagree on who a
 * session's launchers are. A link can only be added to the chain, and the rules take the strictest link, so it only tightens.
 */
export function launcherIdsOf(
  sessionId: string,
  get: (id: string) => { parentSessionId?: string | undefined; launchedBySessionId?: string | undefined } | undefined,
  maxDepth: number = MAX_LAUNCHER_DEPTH,
): { ids: string[]; cut: boolean } {
  const ids: string[] = []
  // Each launcher knows the path that led to it: a link back to anything on that path is a cycle, an id met by a second route (a diamond) is not.
  const paths = new Map<string, Set<string>>([[sessionId, new Set([sessionId])]])
  const queue: string[] = [sessionId]
  let cut = false
  for (let at = 0; at < queue.length; at++) {
    const here = queue[at]!
    const path = paths.get(here)!
    const row = get(here)
    for (const next of [row?.parentSessionId, row?.launchedBySessionId]) {
      if (next === undefined) continue
      if (path.has(next)) { cut = true; continue }
      if (paths.has(next)) continue
      if (ids.length >= maxDepth) return { ids, cut: true }
      paths.set(next, new Set([...path, next]))
      ids.push(next)
      queue.push(next)
    }
  }
  return { ids, cut }
}

/** The attested agent of a session and its launchers, nearest first. Labels and declared names are never read. */
export function agentChainOf(
  sessionId: string | undefined,
  get: (id: string) => IdentityRowWithParent | undefined,
  maxDepth: number = MAX_LAUNCHER_DEPTH,
): { agent: AgentIdentity; launchers: AgentIdentity[] } {
  const identityOf = (id: string | undefined, row: IdentityRowWithParent | undefined): AgentIdentity => {
    const who = attestedIdentityOf(id, row)
    return who.identified ? { operator: who.operator, ...(who.proved ? {} : { unproved: true as const }) } : {}
  }
  if (sessionId === undefined) return { agent: {}, launchers: [] }
  // A chain cut short may hide a stricter launcher: count it as an unidentified one.
  const chain = launcherIdsOf(sessionId, get, maxDepth)
  const launchers = chain.ids.map(id => identityOf(id, get(id)))
  if (chain.cut) launchers.push({})
  return { agent: identityOf(sessionId, get(sessionId)), launchers }
}

/** The explanation of one resolution, as `permissions_explain` returns it. */
export function explainPolicy(input: PolicyInput): { policy: PolicyResolution; source: string } {
  return describePolicy(resolvePolicy(input))
}

/** The words for a resolution already made (by `resolvePolicy`, or by the gate's own `resolveLoaded`). */
export function describePolicy(policy: PolicyResolution): { policy: PolicyResolution; source: string } {
  const source =
    policy.source === "current-path" ? "today's path: no rule applies, the call is decided as it is without rules"
    : policy.source === "unsealed-stricter" ? "an unsealed rule, stricter than the sealed copy for this call"
    : policy.source === "sealed" ? "the sealed copy of the rules"
    : policy.source === "unreadable" ? "rules that cannot be read: the owner is asked"
    : "a refusal no rule changes"
  // An agent whose operator was named without proof: its own `allow` or `notify` did not count, and the explanation says which.
  const ignored = policy.ignoredOwnAllow === undefined
    ? ""
    : `; the \`allow\` (or \`notify\`) written for this agent (${policy.ignoredOwnAllow.join(", ")}) was read as not written, because the operator it was launched with was not proved at launch`
  // A rule that played on another reading of the command: the explanation names the command that was read.
  // The command is masked and cut like everywhere a person reads it, in the explanation and in `policy.reading` alike.
  const shown = policy.reading === undefined ? undefined : { ...policy.reading, text: shownCommand(policy.reading.text) }
  const read = shown === undefined
    ? ""
    : `; the rule played on the command read as \`${shown.text}\`` +
      (shown.via !== "" ? ` (through ${shown.via})` : "") +
      (shown.doubtful ? ", which could not be split with certainty, so it is a question for a person and not a refusal" : "")
  const noticed = policy.verdict === "notify" ? "; the call goes through and a notice is written for the person (it is asked instead when the notice cannot be written)" : ""
  return { policy: shown === undefined ? policy : { ...policy, reading: shown }, source: source + noticed + ignored + read }
}

export type { PolicyCall, RulesInput }
