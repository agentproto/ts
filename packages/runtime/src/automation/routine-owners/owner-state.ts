/**
 * Durable reconciler state for the routine registrar: which routine ids had a
 * live cron job at the last pass, and which owner (a source: the workspace
 * `.routines/` folder, or an installed app) declared each one. The owner is
 * stored next to the id and never re-derived from the id, so an id containing
 * `/` still belongs to the right owner.
 *
 * File shape: `{ registered: string[], owners: { [routineId]: owner }, cardOwners: { [cardPath]: owner } }`.
 * A file written before owners (or `cardOwners`) existed lacks that key and loads with an empty map;
 * the registrar then attaches each job to the source that declares it.
 */

import { readFileSync, mkdirSync, writeFileSync, renameSync } from "node:fs"
import { dirname } from "node:path"

export interface RoutineReconcilerState {
  registered: Set<string>
  /** routine id (the full cron label suffix) -> owner key */
  owners: Map<string, string>
  /** agent card path -> owner (`agent:<cardKey>`), so an unreadable card keeps only its own jobs after a restart. */
  cardOwners: Map<string, string>
}

/** Owner key of the workspace `.routines/` source. */
export const WORKSPACE_OWNER = "workspace"
/** Owner key of an installed app's routines. */
export const appOwner = (appId: string): string => `app:${appId}`
/** Owner key of one agent card's routines; `cardKey` is the walk's unique key (`agentCardKey`). */
export const agentOwner = (cardKey: string): string => `agent:${cardKey}`

export function loadReconcilerState(path: string): RoutineReconcilerState {
  const state: RoutineReconcilerState = { registered: new Set(), owners: new Map(), cardOwners: new Map() }
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { registered?: unknown; owners?: unknown } | null
    if (Array.isArray(parsed?.registered)) {
      for (const id of parsed.registered) if (typeof id === "string") state.registered.add(id)
    }
    const owners = parsed?.owners
    if (owners && typeof owners === "object" && !Array.isArray(owners)) {
      for (const [id, owner] of Object.entries(owners)) if (typeof owner === "string") state.owners.set(id, owner)
    }
    const cards = (parsed as { cardOwners?: unknown } | null)?.cardOwners
    if (cards && typeof cards === "object" && !Array.isArray(cards)) {
      for (const [path, owner] of Object.entries(cards)) if (typeof owner === "string") state.cardOwners.set(path, owner)
    }
  } catch {
    // Missing or unreadable: start empty, as before.
  }
  return state
}

export function saveReconcilerState(path: string, state: RoutineReconcilerState): void {
  try {
    mkdirSync(dirname(path), { recursive: true })
    const tmp = `${path}.tmp.${process.pid}`
    const owners: Record<string, string> = {}
    for (const id of [...state.owners.keys()].sort()) owners[id] = state.owners.get(id) as string
    const cardOwners: Record<string, string> = {}
    for (const path of [...state.cardOwners.keys()].sort()) cardOwners[path] = state.cardOwners.get(path) as string
    writeFileSync(
      tmp,
      JSON.stringify({ registered: [...state.registered].sort(), owners, cardOwners, updatedAt: new Date().toISOString() }, null, 2) + "\n",
      "utf8",
    )
    renameSync(tmp, path)
  } catch {
    // Best-effort, like the scheduler's own persistence: a disk failure must
    // not abort a reconcile that already (re)registered the live jobs.
  }
}
