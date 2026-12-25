/**
 * What the session of an app may not ask the daemon to do. An app's session is confined to the app's own directories, but the
 * daemon is not: a tool that changes the daemon's settings, runs something for the caller or reads outside the app would do for
 * the session what the session itself cannot. Judged from the session at each call, never from what the caller says about itself.
 * A session that belongs to no app is never judged here.
 */

import { canonicalizePath } from "@agentproto/command-sandbox"
import { isAbsolute, resolve } from "node:path"
import { isPathWithin, resolveBoundaryPath, type AppBoundary } from "../boundary.js"
import { appSessionOf, type AppSessionSource } from "./lookup.js"

export const APP_SESSION_RULE = "app-session"

/** Tools no session of an app may call, whatever the arguments. */
const NEVER: Readonly<Record<string, string>> = {
  config_set: "changes the daemon's own settings",
  app_install: "installs an app on this machine",
  mcp_import: "connects a server for every session",
  sandbox_exec: "runs a command outside the app's directories, with the daemon's accounts",
  desktop_conversation_list: "reads the desktop apps' conversations",
  desktop_conversation_read: "reads the desktop apps' conversations",
  desktop_conversation_create: "writes in the desktop apps' conversations",
  desktop_conversation_ask: "writes in the desktop apps' conversations",
}

/** The tools that write, read and delete a driver manifest at any path of this machine. */
const DRIVER_TOOLS: ReadonlySet<string> = new Set(["create", "load", "list", "update", "resolve", "delete"].map(verb => `${verb}_driver`))

/** The tools that read, change or answer the workflow run named by `runId`. */
const RUN_TOOLS: ReadonlySet<string> = new Set([
  "workflow_status", "run_events", "workflow_artifact_get", "workflow_publish", "workflow_cancel", "workflow_retry", "workflow_escalation_resolve",
])

const text = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined)

/** Why the path the session gives as `field` is not one it can itself read (or write). A path left out is not judged. */
function pathRefusal(b: AppBoundary, input: Record<string, unknown>, field: string, access: "read" | "write"): string | undefined {
  const path = text(input[field])
  if (path === undefined) return undefined
  if (!isAbsolute(path)) return `\`${field}\` must be an absolute path inside app '${b.appId}'`
  try {
    resolveBoundaryPath(b, path, access)
    return undefined
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
}

/** A directory the session names for a run becomes readable to that run's sessions: it must already be readable to this one. */
const cwdRefusal = (b: AppBoundary, input: Record<string, unknown>): string | undefined => pathRefusal(b, input, "cwd", "read")

/** Only the runs of the session's own app. A run of no app, and one the daemon does not know, get the same answer. */
function runToolRefusal(b: AppBoundary, tool: string, input: Record<string, unknown>, source: AppSessionSource | undefined): string | undefined {
  const runId = text(input.runId)
  // The tool's own schema refuses a call with no run.
  if (runId === undefined) return undefined
  if (source?.appOfRun(runId) !== b.appId) return `a session of app '${b.appId}' only reaches the workflow runs of that app`
  return tool === "workflow_publish" ? pathRefusal(b, input, "to", "write") : undefined
}

/** A run may only name its own app, and only be supervised by a session of that app. */
function runRefusal(b: AppBoundary, input: Record<string, unknown>): string | undefined {
  const appId = text(input.appId)
  if (appId !== undefined && appId !== b.appId) return `a session of app '${b.appId}' cannot start a workflow as app '${appId}'`
  const supervisor = text(input.supervisorSessionId)
  if (supervisor !== undefined && appSessionOf(supervisor)?.boundary.appId !== b.appId) {
    return `\`supervisorSessionId\` must be a session of app '${b.appId}'`
  }
  return cwdRefusal(b, input)
}

function workflowFileRefusal(b: AppBoundary, input: Record<string, unknown>, source: AppSessionSource | undefined): string | undefined {
  const path = text(input.path)
  // The tool's own schema refuses a call with no path.
  if (path === undefined) return undefined
  const file = resolve(path)
  // Declared by the app, and not in a directory its sessions can write: a declared path must not lead to a file they wrote.
  const real = canonicalizePath(file)
  if (source?.declaringApp(file) !== b.appId || b.writable.some(w => isPathWithin(real, canonicalizePath(w)))) {
    return `only a workflow that app '${b.appId}' declares in its manifest can be run by its sessions`
  }
  return runRefusal(b, input)
}

function isMaintenanceApp(b: AppBoundary, source: AppSessionSource | undefined): boolean {
  const dir = source?.maintenanceAppDir()
  return dir !== undefined && canonicalizePath(b.root) === canonicalizePath(dir)
}

/** Why the session of an app may not make this call, or undefined: the call is allowed, or the session belongs to no app. */
export function appSessionRefusal(sessionId: string | undefined, tool: string, input: Record<string, unknown> | undefined): string | undefined {
  const session = appSessionOf(sessionId)
  if (session === undefined) return undefined
  const { boundary, source } = session
  const args = input ?? {}
  if (Object.hasOwn(NEVER, tool)) return `not available to a session of an app ('${boundary.appId}'): it ${NEVER[tool]}`
  if (DRIVER_TOOLS.has(tool)) return `not available to a session of an app ('${boundary.appId}'): it works on files outside the app`
  switch (tool) {
    case "maintain_run":
      return isMaintenanceApp(boundary, source) ? undefined : `not available to a session of an app ('${boundary.appId}'): it works on repositories outside the app`
    case "workflow_run_file":
      return workflowFileRefusal(boundary, args, source)
    case "workflow_start":
      // The agents of a run get their boundary from the installed app.
      return source?.isInstalled(boundary.appId) ? runRefusal(boundary, args) : `app '${boundary.appId}' is not installed any more`
    case "app_run":
      // Its agents get the rights of the app that is run.
      return args.appId === boundary.appId ? cwdRefusal(boundary, args) : `a session of app '${boundary.appId}' can only run that app`
    default:
      return RUN_TOOLS.has(tool) ? runToolRefusal(boundary, tool, args, source) : undefined
  }
}

/** The app a workflow started by this session runs as, so that the sessions of its steps get the app's boundary. */
export function appOfCaller(sessionId: string | undefined): { appId: string } | undefined {
  const session = appSessionOf(sessionId)
  return session === undefined ? undefined : { appId: session.boundary.appId }
}
