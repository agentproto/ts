/**
 * What a session started on behalf of a run inherits from the sessions that started the run: their explicit tool refusals
 * (never their surface lists, which may be narrower on purpose), added to the refusals the session has of its own.
 */

import type { RunLauncher } from "@agentproto/run"
import type { Grant } from "@agentproto/policy"
import { toolDenyRefusal } from "../tools/tool-deny-refusal.js"
import { configuredInheritDenyMode, noteInheritedForRun, type InheritDenyMode } from "../tools/inherit-deny.js"
import { inheritedRefusalsOf, unionGrants, type RefusalRow } from "./inherited-refusals.js"

/** What a launcher carried at launch as its own, as grants. The run record types them loosely (`@agentproto/run` does not depend on the policy package); this is the one place that reads them back. */
function ownSnapshotOf(l: RunLauncher): Grant[] {
  return (l.denyGrants ?? []) as Grant[]
}

/** What a launcher inherited, as grants, whether or not the setting applies it. */
export function inheritedSnapshotOf(l: RunLauncher): Grant[] {
  return (l.inheritedDenyGrants ?? []) as Grant[]
}

/** The setting as one call read it, and the launchers as that call saw them (their refusals as the sessions have them now). */
export interface LaunchersNow {
  readonly launchers: readonly RunLauncher[]
  readonly mode: InheritDenyMode
}

/**
 * The refusals that apply for a launcher: its own, and what it inherited only when the setting is `on`. The single
 * conversion of a launcher's refusals to grants, so a run and a session read the setting the same way. The setting is passed
 * in: a call reads it once (`launchersNow`) and hands that value to everything that judges the call.
 */
export function snapshotGrantsOf(l: RunLauncher, mode: InheritDenyMode): Grant[] {
  const own = ownSnapshotOf(l)
  return mode === "on" && l.inheritedDenyGrants?.length ? unionGrants(own, inheritedSnapshotOf(l)) : own
}

/** `snapshotGrantsOf`, and under `report` one line when the inherited refusals alone would refuse `tool`. */
export function grantsJudgedFor(l: RunLauncher, tool: string, mode: InheritDenyMode): Grant[] {
  noteInheritedForRun(ownSnapshotOf(l), inheritedSnapshotOf(l), tool, l.sessionId, mode)
  return snapshotGrantsOf(l, mode)
}

/** What the launchers inherited, once each, whatever the setting: the copy a session started for the run keeps (inert under `report`). */
export function inheritedCopyOf(launchers: readonly RunLauncher[] | undefined): Grant[] {
  return unionGrants([], (launchers ?? []).flatMap(inheritedSnapshotOf))
}

/**
 * What the launchers carried as their own, once each, whatever the setting: the only refusals a session started for the run
 * takes as its own. What they inherited goes apart (`inheritedCopyOf`), so turning the setting back to `report` releases it
 * while the launchers' own refusals keep binding.
 */
export function ownDenyGrants(launchers: readonly RunLauncher[] | undefined): Grant[] {
  return unionGrants([], (launchers ?? []).flatMap(ownSnapshotOf))
}

/** `own` and `inherited`, once each. */
export function mergeDenyGrants(own: readonly Grant[] | undefined, inherited: readonly Grant[]): Grant[] {
  const seen = new Set((own ?? []).map(g => JSON.stringify(g)))
  return [...(own ?? []), ...inherited.filter(g => !seen.has(JSON.stringify(g)))]
}

/** The first launcher that is explicitly refused `tool`, with the reason. */
export function launcherRefusedTool(now: LaunchersNow, tool: string): { sessionId: string; reason: string } | undefined {
  for (const l of now.launchers) {
    const r = toolDenyRefusal(grantsJudgedFor(l, tool, now.mode), tool, l.sessionId)
    if (r !== undefined) return { sessionId: l.sessionId, reason: r.reason }
  }
  return undefined
}

type Rows = { get(id: string): (RefusalRow & { toolDenyGrants?: readonly Grant[]; toolRestrictions?: { denyTools?: readonly string[] } }) | undefined }

/** The tool names of two deny lists, once each; undefined when both are empty. */
function mergeDenyTools(a: readonly string[] | undefined, b: readonly string[] | undefined): string[] | undefined {
  const all = [...new Set([...(a ?? []), ...(b ?? [])])]
  return all.length > 0 ? all : undefined
}

/** The launcher with what its session is refused today (explicit refusals and deny list) added to the copy taken at launch, own and inherited each kept apart. */
export function refreshedLauncher(l: RunLauncher, sessions: Rows): RunLauncher {
  const row = sessions.get(l.sessionId)
  const inherited = mergeDenyGrants(inheritedSnapshotOf(l), row === undefined ? [] : inheritedRefusalsOf(l.sessionId, id => sessions.get(id)))
  const own = mergeDenyGrants(ownSnapshotOf(l), row?.toolDenyGrants ?? [])
  const denyTools = mergeDenyTools(l.denyTools, row?.toolRestrictions?.denyTools)
  const { denyGrants: _o, inheritedDenyGrants: _i, denyTools: _d, ...rest } = l
  return { ...rest, ...(own.length > 0 ? { denyGrants: own } : {}), ...(inherited.length > 0 ? { inheritedDenyGrants: inherited } : {}), ...(denyTools !== undefined ? { denyTools } : {}) }
}

/**
 * Two copies of the same session's launcher (a run's context and a fresh snapshot, say) as one: every refusal either carries, own
 * and inherited kept apart, and the deny list of both. Whether the session was proved is the first copy's, as before: merging
 * never makes a session more proved than the copy the run already had.
 */
export function mergedLauncher(first: RunLauncher, second: RunLauncher): RunLauncher {
  const own = mergeDenyGrants(ownSnapshotOf(first), ownSnapshotOf(second))
  const inherited = mergeDenyGrants(inheritedSnapshotOf(first), inheritedSnapshotOf(second))
  const denyTools = mergeDenyTools(first.denyTools, second.denyTools)
  // Both copies are of one session (the callers match them by id), and a session keeps the app it was started for: never two apps here.
  const appBoundary = first.appBoundary ?? second.appBoundary
  return { sessionId: first.sessionId, proved: first.proved, ...(own.length > 0 ? { denyGrants: own } : {}), ...(inherited.length > 0 ? { inheritedDenyGrants: inherited } : {}), ...(denyTools !== undefined ? { denyTools } : {}), ...(appBoundary !== undefined ? { appBoundary } : {}) }
}

/**
 * The launchers as the sessions have them now, and the `tools.inheritDeny` setting, each read once for the call. The setting is
 * read only when a launcher carries refusals it inherited (as launched, or as its session has them now): what the setting decides
 * is whether those apply, so with none there is nothing to read. `sessions` is omitted for launchers already refreshed.
 */
export async function launchersNow(launchers: readonly RunLauncher[] | undefined, sessions?: Rows): Promise<LaunchersNow> {
  const list = (launchers ?? []).map(l => (sessions === undefined ? l : refreshedLauncher(l, sessions)))
  const mode = list.some(l => inheritedSnapshotOf(l).length > 0) ? await configuredInheritDenyMode() : "report"
  return { launchers: list, mode }
}
