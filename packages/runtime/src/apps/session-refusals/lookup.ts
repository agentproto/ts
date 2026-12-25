/**
 * Which app a session belongs to, for the code that judges a call but holds no sessions registry (the call gate, the cron
 * scheduler's creation check). Each gateway installs its own lookup; a session is answered by the gateway that owns it.
 *
 * Also carries an app's boundary across an in-process call that has no caller: a cron job an app's session made fires from the
 * daemon's timer, so the agent it starts has no parent to inherit the boundary from.
 */

import { AsyncLocalStorage } from "node:async_hooks"
import { spawningCallerContext } from "../../spawn/caller-context.js"
import { launcherIdsOf } from "../../approvals/rules/explain.js"
import { APP_AGENT_META_KEY } from "../../sessions/env.js"
import { APP_BOUNDARY_META_KEY, boundaryFromMeta, type AppBoundary } from "../boundary.js"

interface SessionRow {
  readonly meta?: Readonly<Record<string, string>> | undefined
  readonly posture?: unknown
  readonly parentSessionId?: string | undefined
  readonly launchedBySessionId?: string | undefined
}
interface SessionRows {
  get(id: string): SessionRow | undefined
}

/** What one gateway installs. */
export interface AppSessionSource {
  readonly sessions: SessionRows
  /** The installed app that declares this workflow file in its manifest, or undefined. */
  readonly declaringApp: (workflowPath: string) => string | undefined
  /** The app a workflow run belongs to; undefined for a run of no app and for one the daemon does not know. */
  readonly appOfRun: (runId: string) => string | undefined
  /** The app an `app_run` started; undefined for one the daemon does not know. */
  readonly appOfAppRun: (appRunId: string) => string | undefined
  /** Whether the app is installed now. */
  readonly isInstalled: (appId: string) => boolean
  /** Why this installed app needs a newer agentproto than the gateway's, or undefined. Absent: never. */
  readonly hostProblem?: (appId: string) => string | undefined
  /** The directory of the maintenance app shipped with the daemon, or undefined when it is not there. */
  readonly maintenanceAppDir: () => string | undefined
  /** Whether the gateway has `apps.door` on. Absent: off. */
  readonly doorOn?: () => boolean
}

const sources = new Set<WeakRef<AppSessionSource>>()
/** Keeps a source for as long as its sessions registry lives. */
const kept = new WeakMap<object, AppSessionSource>()
/** The app sessions each gateway has judged: a run one of them started is still judged as theirs once its record is erased. */
const seen = new WeakMap<AppSessionSource, Map<string, AppBoundary>>()

/** Installs a gateway's source. It lives as long as the gateway's sessions registry: once that is gone nothing is left here. */
export function installAppSessionSource(source: AppSessionSource): void {
  for (const ref of sources) if (ref.deref() === undefined) sources.delete(ref)
  const previous = kept.get(source.sessions)
  if (previous !== undefined) for (const ref of sources) if (ref.deref() === previous) sources.delete(ref)
  kept.set(source.sessions, source)
  sources.add(new WeakRef(source))
}

function remember(source: AppSessionSource, sessionId: string, boundary: AppBoundary): void {
  const known = seen.get(source) ?? new Map<string, AppBoundary>()
  known.set(sessionId, boundary)
  seen.set(source, known)
}

/**
 * The boundary of the app session `sessionId`, with the gateway that owns it; undefined for any other session. `carried` is what a
 * run kept of it, read when no gateway knows the session (its record was erased and the daemon restarted since).
 */
export function appSessionOf(sessionId: string | undefined, carried?: string): { boundary: AppBoundary; source: AppSessionSource | undefined } | undefined {
  if (sessionId === undefined) return undefined
  for (const ref of sources) {
    const source = ref.deref()
    const row = source?.sessions.get(sessionId)
    if (row === undefined) continue
    const boundary = boundaryFromMeta(row.meta)
    if (source === undefined || boundary === undefined) return undefined
    remember(source, sessionId, boundary)
    return { boundary, source }
  }
  // A session whose driver is starting has no row yet: its spawn staged the same fields.
  const starting = boundaryFromMeta(spawningCallerContext(sessionId)?.meta)
  if (starting !== undefined) return { boundary: starting, source: sourceWith(starting.appId) }
  for (const ref of sources) {
    const source = ref.deref()
    const boundary = source === undefined ? undefined : seen.get(source)?.get(sessionId)
    if (boundary !== undefined) return { boundary, source }
  }
  const kept = carried === undefined ? undefined : boundaryFromMeta({ [APP_BOUNDARY_META_KEY]: carried })
  return kept === undefined ? undefined : { boundary: kept, source: sourceWith(kept.appId) }
}

/** What a session's own record and those of the sessions that launched it say of the apps behind it. */
export interface AppChain {
  /** The app the session itself belongs to. */
  readonly own: string | undefined
  /** Every app a session of the chain belongs to, this one included; empty for a session of no app. */
  readonly apps: readonly string[]
  /** A session of the chain says it belongs to an app that cannot be told, or the chain could not be read to its end. */
  readonly doubtful: boolean
  /** The session's own record. */
  readonly meta: SessionRow["meta"]
}

/** Read along the parent and the launcher of each session (`launcherIdsOf`), never from what the call says. */
export function appChainOf(sessionId: string): AppChain {
  const rowOf = (id: string): SessionRow | undefined => {
    for (const ref of sources) {
      const row = ref.deref()?.sessions.get(id)
      if (row !== undefined) return row
    }
    return undefined
  }
  let doubtful = false
  const appOf = (id: string): string | undefined => {
    const meta = rowOf(id)?.meta
    const inside = boundaryFromMeta(meta)?.appId
    const agentOf = meta?.[APP_AGENT_META_KEY]
    if ((meta?.[APP_BOUNDARY_META_KEY] !== undefined && inside === undefined) || (inside !== undefined && agentOf !== undefined && inside !== agentOf)) doubtful = true
    return inside ?? agentOf ?? appSessionOf(id)?.boundary.appId
  }
  const own = appOf(sessionId)
  const { ids, cut } = launcherIdsOf(sessionId, rowOf)
  const apps = [own, ...ids.map(appOf)].filter(app => app !== undefined)
  return { own, apps: [...new Set(apps)], doubtful: doubtful || cut, meta: rowOf(sessionId)?.meta }
}

/** The gateway where this app is installed: a session that is only starting is in no registry yet. */
function sourceWith(appId: string): AppSessionSource | undefined {
  for (const ref of sources) {
    const source = ref.deref()
    if (source?.isInstalled(appId)) return source
  }
  return undefined
}

/** Why an app needs a newer agentproto than this one, or undefined. Answered by the last gateway installed that has the app. */
export function hostProblemOfApp(appId: string | undefined): string | undefined {
  if (appId === undefined) return undefined
  const owner = [...sources].map(ref => ref.deref()).filter(source => source?.isInstalled(appId)).at(-1)
  return owner?.hostProblem?.(appId)
}

const inherited = new AsyncLocalStorage<AppBoundary>()

/** Runs `fn` so that an agent it starts gets `boundary`, as a child of the app's session would. Undefined: runs it unchanged. */
export function withInheritedBoundary<T>(boundary: AppBoundary | undefined, fn: () => T): T {
  return boundary === undefined ? fn() : inherited.run(boundary, fn)
}

/** The boundary {@link withInheritedBoundary} carries to the spawn under way, or undefined. */
export function inheritedBoundary(): AppBoundary | undefined {
  return inherited.getStore()
}
