/**
 * What a session started on behalf of a run inherits from the sessions that started the run: their explicit tool refusals
 * (never their surface lists, which may be narrower on purpose), added to the refusals the session has of its own.
 */

import type { RunLauncher } from "@agentproto/run"
import type { Grant } from "@agentproto/policy"
import { toolDenyRefusal } from "../tools/tool-deny-gate.js"

/** The refusals a launcher carried at launch. The run record types them loosely (`@agentproto/run` does not depend on the policy package); this is the one place that reads them back as grants. */
export function snapshotGrantsOf(l: RunLauncher): Grant[] {
  return (l.denyGrants ?? []) as Grant[]
}

/** Every refusal the launchers carried, once each. */
export function inheritedDenyGrants(launchers: readonly RunLauncher[] | undefined): Grant[] {
  const seen = new Set<string>()
  const out: Grant[] = []
  for (const l of launchers ?? []) {
    for (const g of snapshotGrantsOf(l)) {
      const key = JSON.stringify(g)
      if (!seen.has(key)) { seen.add(key); out.push(g) }
    }
  }
  return out
}

/** `own` and `inherited`, once each. */
export function mergeDenyGrants(own: readonly Grant[] | undefined, inherited: readonly Grant[]): Grant[] {
  const seen = new Set((own ?? []).map(g => JSON.stringify(g)))
  return [...(own ?? []), ...inherited.filter(g => !seen.has(JSON.stringify(g)))]
}

/** The first launcher that is explicitly refused `tool`, with the reason. */
export function launcherRefusedTool(launchers: readonly RunLauncher[] | undefined, tool: string): { sessionId: string; reason: string } | undefined {
  for (const l of launchers ?? []) {
    const r = toolDenyRefusal(snapshotGrantsOf(l), tool, l.sessionId)
    if (r !== undefined) return { sessionId: l.sessionId, reason: r.reason }
  }
  return undefined
}

/** What a launcher is refused now: the copy taken at launch and, while the session still exists, what it is refused today. */
export function refusalsOf(l: RunLauncher, sessions: { get(id: string): { toolDenyGrants?: readonly Grant[] } | undefined }): Grant[] {
  return mergeDenyGrants(snapshotGrantsOf(l), sessions.get(l.sessionId)?.toolDenyGrants ?? [])
}
