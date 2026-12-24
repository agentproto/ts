/**
 * What a session started on behalf of a run inherits from the sessions that started the run: their explicit tool refusals
 * (never their surface lists, which may be narrower on purpose), added to the refusals the session has of its own.
 */

import type { RunLauncher } from "@agentproto/run"
import type { Grant } from "@agentproto/policy"
import { toolDenyRefusal } from "../tools/tool-deny-gate.js"
import { configuredInheritDenyMode, inheritDenyModeNow, noteInheritedForRun } from "../tools/inherit-deny.js"
import { inheritedRefusalsOf, unionGrants, type RefusalRow } from "./inherited-refusals.js"

/** What a launcher carried at launch as its own, as grants. The run record types them loosely (`@agentproto/run` does not depend on the policy package); this is the one place that reads them back. */
function ownSnapshotOf(l: RunLauncher): Grant[] {
  return (l.denyGrants ?? []) as Grant[]
}

/** What a launcher inherited, as grants, whether or not the setting applies it. */
export function inheritedSnapshotOf(l: RunLauncher): Grant[] {
  return (l.inheritedDenyGrants ?? []) as Grant[]
}

/**
 * The refusals that apply for a launcher: its own, and what it inherited only when `tools.inheritDeny` is `on`. The single
 * conversion of a launcher's refusals to grants, so a run and a session read the setting the same way.
 */
export function snapshotGrantsOf(l: RunLauncher): Grant[] {
  const own = ownSnapshotOf(l)
  return inheritDenyModeNow() === "on" && l.inheritedDenyGrants?.length ? unionGrants(own, inheritedSnapshotOf(l)) : own
}

/** `snapshotGrantsOf`, and under `report` one line when the inherited refusals alone would refuse `tool`. */
export function grantsJudgedFor(l: RunLauncher, tool: string): Grant[] {
  noteInheritedForRun(ownSnapshotOf(l), inheritedSnapshotOf(l), tool, l.sessionId)
  return snapshotGrantsOf(l)
}

/** What the launchers inherited, once each, whatever the setting: the copy a session started for the run keeps (inert under `report`). */
export function inheritedCopyOf(launchers: readonly RunLauncher[] | undefined): Grant[] {
  return unionGrants([], (launchers ?? []).flatMap(inheritedSnapshotOf))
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
    const r = toolDenyRefusal(grantsJudgedFor(l, tool), tool, l.sessionId)
    if (r !== undefined) return { sessionId: l.sessionId, reason: r.reason }
  }
  return undefined
}

type Rows = { get(id: string): (RefusalRow & { toolDenyGrants?: readonly Grant[] }) | undefined }

/** The launcher with what its session is refused today added to the copy taken at launch, own and inherited each kept apart. */
export function refreshedLauncher(l: RunLauncher, sessions: Rows): RunLauncher {
  const row = sessions.get(l.sessionId)
  const inherited = mergeDenyGrants(inheritedSnapshotOf(l), row === undefined ? [] : inheritedRefusalsOf(l.sessionId, id => sessions.get(id)))
  const own = mergeDenyGrants(ownSnapshotOf(l), row?.toolDenyGrants ?? [])
  const { denyGrants: _o, inheritedDenyGrants: _i, ...rest } = l
  return { ...rest, ...(own.length > 0 ? { denyGrants: own } : {}), ...(inherited.length > 0 ? { inheritedDenyGrants: inherited } : {}) }
}

/** What a launcher is refused now, for `tool` when given (under `report` that is what a line is written about). */
export function refusalsOf(l: RunLauncher, sessions: Rows, tool?: string): Grant[] {
  const now = refreshedLauncher(l, sessions)
  return tool === undefined ? snapshotGrantsOf(now) : grantsJudgedFor(now, tool)
}

/**
 * Reads the `tools.inheritDeny` setting, once, when a launcher carries refusals it inherited (as launched, or as its session has them now):
 * what the setting decides is whether those apply, so with none there is nothing to read. The setting is then known to `snapshotGrantsOf`.
 */
export async function readInheritDenyModeFor(launchers: readonly RunLauncher[] | undefined, sessions?: Rows): Promise<void> {
  for (const l of launchers ?? []) {
    if (inheritedSnapshotOf(sessions === undefined ? l : refreshedLauncher(l, sessions)).length > 0) {
      await configuredInheritDenyMode()
      return
    }
  }
}
