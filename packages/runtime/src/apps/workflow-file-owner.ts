/**
 * Which installed app a workflow file belongs to. Imports nothing that judges a tool call, so that the workflow runner can use it:
 * those modules import the runner.
 */

import { dirname, resolve } from "node:path"
import { findAppRootFromFile } from "./path-helpers.js"
import type { AppRegistry } from "./registry.js"

/**
 * The installed app whose directory holds the workflow file, or undefined (a file outside every installed app, whatever id it
 * carries). Worked out from the file's own location, never from an input: this is what makes the app of a step "proved".
 */
export function ownerAppOfWorkflowFile(appRegistry: Pick<AppRegistry, "listApps">, workflowPath: string): string | undefined {
  const root = findAppRootFromFile(dirname(resolve(workflowPath)))
  return root === undefined ? undefined : appRegistry.listApps().find(a => resolve(a.dir) === root)?.appId
}

/**
 * The installed app that declares this workflow file in its manifest (`workflows`), or undefined. Stricter than
 * `ownerAppOfWorkflowFile`: a file a session wrote into an app's directory is owned by the app, but not declared by it.
 */
export function declaringAppOfWorkflowFile(appRegistry: Pick<AppRegistry, "listApps">, workflowPath: string): string | undefined {
  const owner = ownerAppOfWorkflowFile(appRegistry, workflowPath)
  if (owner === undefined) return undefined
  const file = resolve(workflowPath)
  return appRegistry.listApps().find(a => a.appId === owner)?.workflows.some(w => resolve(w.path) === file) === true ? owner : undefined
}

/**
 * A run started from a file belongs to the app that declares that file, unless the caller named one. The file says it even when two
 * apps declare a workflow of the same id, where the id alone names neither and the run's agents would be held to no app.
 */
export function withDeclaringApp<T extends { path: string; appId?: string }>(args: T, appRegistry: Pick<AppRegistry, "listApps"> | undefined): T {
  if (args.appId !== undefined || appRegistry === undefined) return args
  const appId = declaringAppOfWorkflowFile(appRegistry, args.path)
  return appId === undefined ? args : { ...args, appId }
}
