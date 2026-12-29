/**
 * Daemon wiring for the routine reconcile, split out of `index.ts` (whose size
 * is capped by the runtime freeze).
 *
 * - {@link createDaemonRoutineRegistrar} builds the AIP-41 registrar with the
 *   daemon's app-routine options, the durable missing-job state and a periodic
 *   supervisor, so a job lost at runtime (or across a restart) is re-registered
 *   and reported instead of staying silently offline.
 * - {@link alertRoutineReconcileMissing} emits the daemon-level alert.
 */

import { join } from "node:path"
import { agentprotoHome } from "../agentproto-home.js"
import type { AppRegistry } from "../apps/registry.js"
import type { CronScheduler } from "../automation/cron-scheduler.js"
import type { HostEventRegistration } from "@agentproto/lifecycle"
import { createRoutineRegistrar, type RoutineRegistrar } from "../automation/routine-registrar.js"
import { scanDaemonWorkflows } from "../workflows/sources.js"
import { createAgentRoutineReader } from "./agent-routine-source.js"
import { createCardWatcher, onAgentCreated, type CardWatchClock, type CardWatchFn } from "./card-watch.js"

/** How long between periodic reconciles. */
export const ROUTINE_RECONCILE_INTERVAL_MS = 5 * 60_000

export interface DaemonRoutineRegistrarDeps {
  workspace: string
  hostEvents: () => readonly HostEventRegistration[]
  cronScheduler: CronScheduler
  dispatchTool: (name: string, inputs: Record<string, unknown>) => Promise<unknown>
  /** Lazy: `index.ts` creates the registry after this call site. */
  appRegistry: () => AppRegistry
  onReconciled: () => Promise<{ active: string[]; refused: Array<{ bindingId: string; error: string }> } | void>
  /** Called when a declared routine's job was missing and got re-registered. */
  onMissing: (ids: readonly string[]) => void
  /** Test doubles for the card watch. */
  cardWatch?: { watch?: CardWatchFn; clock?: CardWatchClock }
}

export function createDaemonRoutineRegistrar(
  deps: DaemonRoutineRegistrarDeps,
): { registrar: RoutineRegistrar; stop: () => void } {
  const { workspace } = deps
  // Assigned below: the reader is built before the registrar it feeds back into.
  let reconcileOnCardChange: () => Promise<unknown> = async () => undefined
  const cardWatcher = createCardWatcher({ workspace, reconcile: () => reconcileOnCardChange(), ...deps.cardWatch })
  const readAgentRoutines = createAgentRoutineReader({
    workspace,
    apps: () => deps.appRegistry().listApps().map(app => ({ appId: app.appId, appDir: app.dir, workflows: app.workflows, agents: app.agents })),
  })
  const registrar = createRoutineRegistrar({
    workspace,
    hostEvents: deps.hostEvents,
    cronScheduler: deps.cronScheduler,
    dispatchTool: deps.dispatchTool,
    workflowRegistry: () => scanDaemonWorkflows({
      apps: () => deps.appRegistry().listApps(),
      servedWorkspace: workspace,
    }),
    appRoutines: () =>
      deps.appRegistry().listApps().flatMap(app =>
        (app.routines ?? []).map(r => ({
          appId: app.appId,
          id: r.id,
          file: r.path,
          appDir: app.dir,
          workflows: app.workflows,
        })),
      ),
    agentRoutines: async read => {
      const result = await readAgentRoutines(read)
      if (read.observeOnly !== true) cardWatcher.sync(result.cardOwners.keys(), result.entries.map(entry => entry.file))
      return result
    },
    appRoutineEnabled: hostId => {
      const at = hostId.lastIndexOf("/")
      return deps.appRegistry().getApp(hostId.slice(0, at))?.routineState?.[hostId.slice(at + 1)]?.enabled === true
    },
    persistAppRoutineEnabled: (hostId, enabled) => {
      const at = hostId.lastIndexOf("/")
      const app = deps.appRegistry().getApp(hostId.slice(0, at))
      const id = hostId.slice(at + 1)
      if (!app?.routines?.some(r => r.id === id)) return false
      deps.appRegistry().upsertApp({ ...app, routineState: { ...(app.routineState ?? {}), [id]: { enabled } } })
      return true
    },
    onReconciled: deps.onReconciled,
    statePath: join(agentprotoHome(), "routine-jobs.json"),
    agentConsentPath: join(agentprotoHome(), "routine-consent.json"),
    onReRegistered: ids => {
      console.warn(
        `[routine-registrar] re-registered ${ids.length} declared routine job(s) that were missing: ${ids.join(", ")}`,
      )
      deps.onMissing(ids)
    },
  })
  // A card change runs the full reconcile: `onReconciled` rescans the cards' `on:` bindings.
  reconcileOnCardChange = () => registrar.reconcile()
  const timer = setInterval(() => {
    // `skipOnReconciled`: a periodic heal must not re-run the heavy
    // install-time side effects on every quiet pass.
    void registrar.reconcile({ skipOnReconciled: true }).catch(err => {
      console.warn(`[routine-registrar] periodic reconcile failed: ${err instanceof Error ? err.message : String(err)}`)
    })
  }, ROUTINE_RECONCILE_INTERVAL_MS)
  timer.unref?.()
  const unsubscribe = onAgentCreated(workspace, () => cardWatcher.trigger())
  return {
    registrar,
    stop: () => {
      clearInterval(timer)
      unsubscribe()
      cardWatcher.close()
    },
  }
}

export function alertRoutineReconcileMissing(
  emit: (event: { type: "heartbeat-error"; at: string; agent?: string; error: string }) => void,
  agent: string | undefined,
  ids: readonly string[],
): void {
  emit({
    type: "heartbeat-error",
    at: new Date().toISOString(),
    ...(agent ? { agent } : {}),
    error: `routine reconcile re-registered ${ids.length} declared job(s) missing from the scheduler: ${ids.join(", ")}`,
  })
}
