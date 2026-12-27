/**
 * What the session of an app may not ask the daemon to do. An app's session is confined to the app's own directories, but the
 * daemon is not: a tool that changes the daemon's settings, runs something for the caller or reads outside the app would do for
 * the session what the session itself cannot. Judged from the session at each call, never from what the caller says about itself.
 * A session that belongs to no app is never judged here.
 */

import { canonicalizePath } from "@agentproto/command-sandbox"
import { isAbsolute, resolve } from "node:path"
import { isPathWithin, resolveBoundaryPath, type AppBoundary } from "../boundary.js"
import { legacyModePosture } from "../../config/session-config.js"
import { appSessionOf, type AppSessionSource } from "./lookup.js"
import { SESSION_TOOL_CHOICES } from "./session-tools.js"

export const APP_SESSION_RULE = "app-session"

const each = (tools: readonly string[], why: string): Record<string, string> => Object.fromEntries(tools.map(tool => [tool, why]))

/** Tools no session of an app may call, whatever the arguments. */
const NEVER: Readonly<Record<string, string>> = {
  config_set: "changes the daemon's own settings",
  ...each(["app_install", "app_install_plan_apply", "app_provision", "app_apply", "app_resync"], "installs or updates an app on this machine"),
  ...each(["app_unapply", "app_uninstall", "app_data_purge", "app_data_relocate"], "removes an installed app, or moves or deletes its data"),
  ...each(["harness_install", "adapter_install"], "installs a program on this machine"),
  ...each(["create", "delete", "import", "update", "set_enabled", "set_models", "refresh_models"].map(verb => `auth_profile_${verb}`), "changes the user's accounts"),
  agent_set_posture: "changes what a session may do without asking the user",
  ...each(["user_preset_save", "user_preset_delete", "harness_preset_create", "harness_preset_delete", "harness_preset_set_default"], "changes the settings the user's sessions start with"),
  mcp_import: "connects a server for every session",
  skill_import: "copies a folder of this machine for every session",
  skill_get: "reads the skill folders of this machine",
  capability_discover: "reads the bundles and the skill registry of this machine",
  sandbox_exec: "runs a command outside the app's directories, with the daemon's accounts",
  ...each(["review_run", "decision_run_review", "policy_attach", "policy_ack", "llm_endpoint_start", "terminal_start", "terminal_input"], "runs commands outside the app's directories"),
  created_tool_call: "runs a tool outside the app's directories",
  mcp_app_tool_call: "calls a server connected to another session",
  ...each(["inbound_watcher_start", "decision_stage_escalate"], "starts agents outside the app's directories"),
  session_migrate: "moves a session to another machine",
  session_continue_interrupted: "prompts the sessions the last restart cut off, whoever they belong to",
  ...each(["remote_enable", "tunnel_create", "app_tunnel", "pair_offer", "pair_confirm", "join_token_create", "device_offer", "app_link_mint"], "opens the daemon to someone else"),
  ...each(["conversation_export", "conversation_locate"], "reads the conversations of any session"),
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

/** The same for the `app_run` named by `appRunId`. */
const APP_RUN_TOOLS: ReadonlySet<string> = new Set(["app_status", "app_stop"])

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

/** The fields of `agent_start` that name another session: the agent started is attached to it, replaces it or takes up its conversation. */
const SESSION_FIELDS = ["parentSessionId", "autoParentSessionId", "parent", "succeeds", "resumeSessionId"] as const
/** The fields of `agent_start` only the daemon itself may give. */
const DAEMON_FIELDS = ["appBoundary", "remoteParent", "credentialRelay", "blindSecrets"] as const

const record = (v: unknown): Record<string, unknown> => {
  // Some clients send an object as its JSON text, which the tool accepts.
  if (typeof v === "string") { try { return record(JSON.parse(v)) } catch { return {} } }
  return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {}
}

/** Starting or restarting a session is no way to choose what it may do without asking: of `posture` and `mode`, only what restricts is taken, and the
 *  harness option that skips the questions is not. `readsOnly`: the session restarted may be read-only now, which `plan` would loosen. */
function postureRefusal(b: AppBoundary, input: Record<string, unknown>, readsOnly = false): string | undefined {
  const mode = typeof input.mode === "string" ? legacyModePosture(input.mode) : undefined
  const restricts = (posture: unknown): boolean => posture === "read-only" || (posture === "plan" && !readsOnly)
  const field = input.posture !== undefined && !restricts(input.posture) ? "posture" : input.mode !== undefined && !restricts(mode) ? "mode"
    : ![undefined, false, "false"].includes(record(input.options).dangerously_skip_permissions as undefined) ? "options.dangerously_skip_permissions" : undefined
  return field === undefined ? undefined
    : `\`${field}\` cannot be given this value by a session of app '${b.appId}': it changes what a session may do without asking the user (\`plan\` and \`read-only\`, which restrict it, are accepted)`
}

/** The same for the posture a start ends up with, whatever gave it: its fields or a preset. Asked by the spawn itself. */
export function startedPostureRefusal(b: AppBoundary, input: { posture?: unknown; options?: unknown }): string | undefined {
  const why = postureRefusal(b, { posture: input.posture, options: input.options })
  return why === undefined ? undefined : `agent_start: ${why}`
}

/** An agent started by the session of an app may only be given a posture that restricts it, and may only be tied to sessions of that app, named by their id. Also asked of its cron jobs. */
export function agentStartRefusal(b: AppBoundary, input: Record<string, unknown>): string | undefined {
  for (const field of DAEMON_FIELDS) if (input[field] !== undefined) return `\`${field}\` cannot be given by a session of app '${b.appId}'`
  const posture = postureRefusal(b, input)
  if (posture !== undefined) return posture
  const resumeFrom = record(input.resumeFrom)
  if (input.resumeFrom !== undefined && (resumeFrom.sessionId === undefined || resumeFrom.label !== undefined || resumeFrom.taskId !== undefined)) {
    return `\`resumeFrom\` must name a session of app '${b.appId}' by its id`
  }
  const named: Array<[string, unknown]> = [...SESSION_FIELDS.map((f): [string, unknown] => [f, input[f]]), ["attach.parent", record(input.attach).parent], ["resumeFrom.sessionId", resumeFrom.sessionId]]
  const foreign = named.find(([, id]) => id !== undefined && (typeof id !== "string" || appSessionOf(id.trim())?.boundary.appId !== b.appId))
  return foreign === undefined ? undefined : `\`${foreign[0]}\` must be a session of app '${b.appId}'`
}

/** The fields by which a session tool names its session. */
const SESSION_NAMES = ["sessionId", "id", "idOrName", "slug"] as const

/** Whether a session named here is read-only, or in a posture this cannot compare; one the daemon does not know by that id counts too. */
function canOnlyReadNow(input: Record<string, unknown>, source: AppSessionSource | undefined): boolean {
  return SESSION_NAMES.filter(f => input[f] !== undefined).some(f => {
    const row = source?.sessions.get(text(input[f]) ?? "")
    return row === undefined || row.posture === "read-only" || typeof row.posture === "object"
  })
}

/** A session tool limited to the app's own sessions: each session it names must be one, by its id. */
function ownSessionRefusal(b: AppBoundary, input: Record<string, unknown>): string | undefined {
  const field = SESSION_NAMES.find(f => input[f] !== undefined && appSessionOf(text(input[f])?.trim())?.boundary.appId !== b.appId)
  return field === undefined ? undefined : `\`${field}\` must be the id of a session of app '${b.appId}'`
}

/** Only the runs of the session's own app. A run of no app, and one the daemon does not know, get the same answer. */
function runToolRefusal(b: AppBoundary, tool: string, input: Record<string, unknown>, source: AppSessionSource | undefined): string | undefined {
  const runId = text(input.runId)
  // The tool's own schema refuses a call with no run.
  if (runId === undefined) return undefined
  if (source?.appOfRun(runId) !== b.appId) return `a session of app '${b.appId}' only reaches the workflow runs of that app`
  return tool === "workflow_publish" ? pathRefusal(b, input, "to", "write") : undefined
}

/** A run may only name its own app, and only be supervised by a session of that app. */
function runRefusal(b: AppBoundary, input: Record<string, unknown>, source: AppSessionSource | undefined): string | undefined {
  const appId = text(input.appId)
  if (appId !== undefined && appId !== b.appId) return `a session of app '${b.appId}' cannot start a workflow as app '${appId}'`
  const supervisor = text(input.supervisorSessionId)
  if (supervisor !== undefined && appSessionOf(supervisor)?.boundary.appId !== b.appId) {
    return `\`supervisorSessionId\` must be a session of app '${b.appId}'`
  }
  const appRunId = text(input.appRunId)
  if (appRunId !== undefined && source?.appOfAppRun(appRunId) !== b.appId) return `\`appRunId\` must be a run of app '${b.appId}'`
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
  return runRefusal(b, input, source)
}

function appRunToolRefusal(b: AppBoundary, input: Record<string, unknown>, source: AppSessionSource | undefined): string | undefined {
  const id = text(input.appRunId)
  return id === undefined || source?.appOfAppRun(id) === b.appId ? undefined : `a session of app '${b.appId}' only reaches the runs of that app`
}

function isMaintenanceApp(b: AppBoundary, source: AppSessionSource | undefined): boolean {
  const dir = source?.maintenanceAppDir()
  return dir !== undefined && canonicalizePath(b.root) === canonicalizePath(dir)
}

/** The tools refused to every session of an app, for the test that calls each of them. */
export const REFUSED_TO_APP_SESSIONS: readonly string[] = [...Object.keys(NEVER), ...DRIVER_TOOLS]

/** Why the session of an app may not make this call (`carried`: see `appSessionOf`), or undefined: the call is allowed, or the session belongs to no app. */
export function appSessionRefusal(sessionId: string | undefined, tool: string, input: Record<string, unknown> | undefined, carried?: string): string | undefined {
  const session = appSessionOf(sessionId, carried)
  if (session === undefined) return undefined
  const { boundary, source } = session
  const args = input ?? {}
  if (Object.hasOwn(NEVER, tool)) return `not available to a session of an app ('${boundary.appId}'): it ${NEVER[tool]}`
  if (DRIVER_TOOLS.has(tool)) return `not available to a session of an app ('${boundary.appId}'): it works on files outside the app`
  switch (tool) {
    case "agent_set_model":
    case "agent_set_effort":
      return ownSessionRefusal(boundary, args)
    case "agent_start":
      return agentStartRefusal(boundary, args)
    case "session_restart":
      return postureRefusal(boundary, args, canOnlyReadNow(args, source))
    case "maintain_run":
      return isMaintenanceApp(boundary, source) ? undefined : `not available to a session of an app ('${boundary.appId}'): it works on repositories outside the app`
    case "workflow_run_file":
      return workflowFileRefusal(boundary, args, source)
    case "workflow_start":
      // The agents of a run get their boundary from the installed app.
      return source?.isInstalled(boundary.appId) ? runRefusal(boundary, args, source) : `app '${boundary.appId}' is not installed any more`
    case "app_run":
      // Its agents get the rights of the app that is run.
      return args.appId === boundary.appId ? cwdRefusal(boundary, args) : `a session of app '${boundary.appId}' can only run that app`
    default:
      if (SESSION_TOOL_CHOICES[tool] === "own-session") return ownSessionRefusal(boundary, args)
      if (APP_RUN_TOOLS.has(tool)) return appRunToolRefusal(boundary, args, source)
      return RUN_TOOLS.has(tool) ? runToolRefusal(boundary, tool, args, source) : undefined
  }
}

/** The app a workflow started by this session runs as, so that the sessions of its steps get the app's boundary. */
export function appOfCaller(sessionId: string | undefined): { appId: string } | undefined {
  const session = appSessionOf(sessionId)
  return session === undefined ? undefined : { appId: session.boundary.appId }
}
