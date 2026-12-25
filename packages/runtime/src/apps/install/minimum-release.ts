/**
 * `requires.agentproto` (AIP-53): the oldest agentproto release an app runs on.
 * Checked at install and update (`performInstall`) and before the app is
 * started (`app_run`, `app_call`, its services, and any run of its workflows,
 * whoever starts it: a tool call, a routine, a cron job, a retry). A refusal leaves everything
 * as it was: an app installed before the host went back to an older release
 * stays installed, with its data, and starts again once the host is updated.
 */
import { versionAtLeast } from "@agentproto/app"
import type { AppRegistry } from "../registry.js"
import { ownerAppOfWorkflowFile } from "../workflow-file-owner.js"

type RunnerApps = Pick<AppRegistry, "getApp" | "listApps" | "hostRelease">

/** Why this host cannot run the app, or undefined. A host that does not know its own release refuses. */
export function minimumReleaseProblem(input: {
  appId: string
  /** The app's `requires.agentproto`. */
  minimum: string | undefined
  /** The release this host counts as (see `AppRegistry.hostRelease`). */
  release: string | undefined
}): string | undefined {
  const { appId, minimum, release } = input
  if (minimum === undefined) return undefined
  if (release === undefined) {
    return `app "${appId}" needs agentproto ${minimum} or later, and this program does not say which release of agentproto it is.`
  }
  let recent = false
  try {
    recent = versionAtLeast(release, minimum)
  } catch {
    // Unreadable on either side: not known to be recent enough.
  }
  if (recent) return undefined
  return `app "${appId}" needs agentproto ${minimum} or later, and this one is ${release}. Update agentproto, restart it, then try again.`
}

/** Throws {@link minimumReleaseProblem} for an installed app about to be started. */
export function assertHostRecentEnough(
  registry: { readonly hostRelease?: string },
  app: { readonly appId: string; readonly requiresAgentproto?: string },
): void {
  const problem = minimumReleaseProblem({ appId: app.appId, minimum: app.requiresAgentproto, release: registry.hostRelease })
  if (problem !== undefined) throw new Error(problem)
}

/**
 * Throws when a workflow run belongs to an installed app that needs a newer host: the app the run is attributed to, and the app
 * whose directory holds the workflow file, whatever app the caller named.
 */
export function assertAppsRecentEnough(registry: RunnerApps | undefined, appId: string | undefined, workflowPath?: string): void {
  if (registry === undefined) return
  const owner = workflowPath === undefined ? undefined : ownerAppOfWorkflowFile(registry, workflowPath)
  for (const id of new Set([appId, owner])) {
    const app = id === undefined ? undefined : registry.getApp(id)
    if (app !== undefined) assertHostRecentEnough(registry, app)
  }
}

/** Why a run of an app cannot be retried (or resumed after a restart), or undefined. Completes `run "<id>" …`. */
export function retryAppProblem(registry: RunnerApps | undefined, run: { readonly appId?: string; readonly path?: string }): string | undefined {
  if (registry === undefined) return undefined
  if (run.appId !== undefined && registry.getApp(run.appId) === undefined) return `belongs to app '${run.appId}', which is not installed any more`
  try {
    assertAppsRecentEnough(registry, run.appId, run.path)
    return undefined
  } catch (err) {
    return `was not started again: ${err instanceof Error ? err.message : String(err)}`
  }
}

/** The release a gateway counts as: what its build is about to become, else its version. */
export function hostReleaseOf(opts: { version?: string; build?: { release?: string } }): { hostRelease?: string } {
  const release = opts.build?.release ?? opts.version
  return release !== undefined ? { hostRelease: release } : {}
}
