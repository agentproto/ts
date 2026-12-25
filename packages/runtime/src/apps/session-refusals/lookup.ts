/**
 * Which app a session belongs to, for the code that judges a call but holds no sessions registry (the call gate, the cron
 * scheduler's creation check). Each gateway installs its own lookup; a session is answered by the gateway that owns it.
 *
 * Also carries an app's boundary across an in-process call that has no caller: a cron job an app's session made fires from the
 * daemon's timer, so the agent it starts has no parent to inherit the boundary from.
 */

import { AsyncLocalStorage } from "node:async_hooks"
import { spawningCallerContext } from "../../spawn/caller-context.js"
import { boundaryFromMeta, type AppBoundary } from "../boundary.js"

interface SessionRows {
  get(id: string): { readonly meta?: Readonly<Record<string, string>> | undefined } | undefined
}

/** What one gateway installs. */
export interface AppSessionSource {
  readonly sessions: SessionRows
  /** The installed app that declares this workflow file in its manifest, or undefined. */
  readonly declaringApp: (workflowPath: string) => string | undefined
  /** Whether the app is installed now. */
  readonly isInstalled: (appId: string) => boolean
  /** The directory of the maintenance app shipped with the daemon, or undefined when it is not there. */
  readonly maintenanceAppDir: () => string | undefined
}

const sources = new Set<WeakRef<AppSessionSource>>()
/** Keeps a source for as long as its sessions registry lives. */
const kept = new WeakMap<object, AppSessionSource>()

/** Installs a gateway's source. It lives as long as the gateway's sessions registry: once that is gone nothing is left here. */
export function installAppSessionSource(source: AppSessionSource): void {
  for (const ref of sources) if (ref.deref() === undefined) sources.delete(ref)
  const previous = kept.get(source.sessions)
  if (previous !== undefined) for (const ref of sources) if (ref.deref() === previous) sources.delete(ref)
  kept.set(source.sessions, source)
  sources.add(new WeakRef(source))
}

/** The boundary of the app session `sessionId`, with the gateway that owns it; undefined for any other session. */
export function appSessionOf(sessionId: string | undefined): { boundary: AppBoundary; source: AppSessionSource | undefined } | undefined {
  if (sessionId === undefined) return undefined
  for (const ref of sources) {
    const source = ref.deref()
    const row = source?.sessions.get(sessionId)
    if (row === undefined) continue
    const boundary = boundaryFromMeta(row.meta)
    return boundary === undefined ? undefined : { boundary, source }
  }
  // A session whose driver is starting has no row yet: its spawn staged the same fields.
  const starting = boundaryFromMeta(spawningCallerContext(sessionId)?.meta)
  return starting === undefined ? undefined : { boundary: starting, source: undefined }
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
