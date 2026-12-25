/**
 * What a run says about the app it may belong to, for the sessions of its steps. The run's attribution is not changed here:
 * a fact is only added when the run carries no app but one may own it.
 */

import { canonicalizePath } from "@agentproto/command-sandbox"
import { isPathWithin } from "../apps/boundary.js"
import type { AppRegistry } from "../apps/registry.js"

export interface RunAppFacts {
  appId?: string
  callerAppId?: string
  /** The run has no app, and an installed app declares its workflow id or holds its file. */
  appUnclear?: true
}

export function runAppFacts(
  appRegistry: Pick<AppRegistry, "listApps"> | undefined,
  run: { appId?: string | undefined; callerApp?: { appId: string } | undefined; workflowId: string; path?: string | undefined },
): RunAppFacts {
  return {
    ...(run.appId !== undefined ? { appId: run.appId } : {}),
    ...(run.callerApp !== undefined ? { callerAppId: run.callerApp.appId } : {}),
    ...(run.appId === undefined && appMayOwn(appRegistry, run) ? { appUnclear: true as const } : {}),
  }
}

function appMayOwn(appRegistry: Pick<AppRegistry, "listApps"> | undefined, run: { workflowId: string; path?: string | undefined }): boolean {
  if (appRegistry === undefined) return false
  const apps = appRegistry.listApps()
  if (apps.some(a => a.workflows.some(w => w.id === run.workflowId))) return true
  if (run.path === undefined) return false
  const real = canonicalizePath(run.path)
  return apps.some(a => isPathWithin(real, canonicalizePath(a.dir)))
}
