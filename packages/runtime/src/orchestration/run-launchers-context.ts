/**
 * The sessions behind a run, carried to the code a tool step calls.
 *
 * A tool step may call a tool that itself starts, retries, calls or spawns something (another run, an imported tool, an app tool, a
 * session). That inner call has no caller of its own, so the gates that judge a caller read the sessions behind the run from here,
 * and a run opened inside inherits the whole list. It is scoped to the step's call, never set on a shared execution context, and it
 * never makes the launcher the ordinary caller of the daemon's internal server (that would change lineage and tool scope).
 *
 * While a step runs under it the request proof of whoever started the run is cut off: a step never passes for the operator, or for a
 * proved session, because of a request that ended long ago.
 */

import { AsyncLocalStorage } from "node:async_hooks"
import type { RunLauncher } from "@agentproto/run"
import { outsideProof, runWithProof, underNewProofHandle } from "../operator-proof/context.js"

/** A launcher as the context carries it: refusals brought up to date for this step, and whether the session is gone. */
export type ContextLauncher = RunLauncher & { gone?: boolean }

const storage = new AsyncLocalStorage<() => readonly ContextLauncher[]>()

/** The sessions behind the run whose step this code runs under; undefined outside such a step. */
export function currentRunLaunchers(): readonly ContextLauncher[] | undefined {
  return storage.getStore()?.()
}

/**
 * Run `fn` as a step of a run those sessions started. Nothing to carry: `fn` runs as it always did. A function is read each time a
 * gate asks, so a refusal added while the step waits (an approval, a long call) is seen by the call that comes after.
 */
export function withRunLaunchers<T>(launchers: readonly ContextLauncher[] | (() => readonly ContextLauncher[]) | undefined, fn: () => T): T {
  if (launchers === undefined || (typeof launchers !== "function" && launchers.length === 0)) return underNewProofHandle(fn)
  const read = typeof launchers === "function" ? launchers : () => launchers
  return storage.run(read, () => runWithProof({ current: () => ({ kind: "anonymous" as const }) }, fn))
}

/** Run `fn` outside any run's context: for what is built once on a step's call and then outlives it (servers, timers, listeners). */
export function outsideRunLaunchers<T>(fn: () => T): T {
  return storage.exit(() => appStorage.exit(() => outsideProof(fn)))
}

/** One box per step, so a step of a run no app owns (`app: undefined`) is told apart from code outside any step. */
const appStorage = new AsyncLocalStorage<{ readonly app: string | undefined }>()

/** The installed app that owns the workflow whose step this code runs under (worked out by the daemon from the workflow file, never from inputs); undefined outside such a step or for a workflow no app owns. */
export function currentRunApp(): string | undefined {
  return appStorage.getStore()?.app
}

/** True inside a step of a run (whether or not an app owns it). */
export function inRunStep(): boolean {
  return appStorage.getStore() !== undefined || storage.getStore() !== undefined
}

/** Run `fn` as a step of a workflow that `appId` owns, or of one no app owns (`undefined`): the context is always set, so a run opened from a step of another app never reads that app as its own. */
export function withRunApp<T>(appId: string | undefined, fn: () => T): T {
  return appStorage.run({ app: appId }, fn)
}
