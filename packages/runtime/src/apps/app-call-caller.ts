/**
 * Who calls through `app_call`: the app of a valid call token, the app a workflow step belongs to, or an app that only declares itself.
 *
 * - A call token the daemon handed to an app tool names that app: it is the calling app (`proved`). A `callerAppId` that names
 *   another app is refused; a token that is malformed, unknown, expired or of another daemon is refused, never read as "no token".
 * - A step of a workflow runs for the app that owns the workflow file, which the daemon worked out when the run started: that app
 *   is the calling app (`proved`) too.
 * - With neither, the declared `callerAppId` is accepted under `report` (counted, written once per pair, never with the content of
 *   the call) and refused under `on`.
 */

import { verifyCallToken } from "../approvals/app-calls/tokens.js"
import { readConfigStrict } from "../approvals/call-gate/daemon.js"
import { CONFIG_FILE_PATH } from "../config/config.js"
import { dirname, resolve } from "node:path"
import { launcherOf } from "../orchestration/run-launchers.js"
import { currentRunApp, currentRunLaunchers, withRunLaunchers, type ContextLauncher } from "../orchestration/run-launchers-context.js"
import type { SessionsRegistry } from "../sessions/types.js"
import type { RunLauncher } from "@agentproto/run"
import { launcherRefusal } from "../tools/launcher-gate.js"
import { grantsJudgedFor, launchersNow, mergedLauncher, refreshedLauncher } from "../sessions/launcher-grants.js"
import { toolDenyRefusal } from "../tools/tool-deny-refusal.js"
import { callerRefusalsNow } from "../tools/inherit-deny.js"
import { daemonToolRefusalFor } from "./daemon-tool-door.js"
import { findAppRootFromFile } from "./path-helpers.js"
import type { AppRegistry } from "./registry.js"

export type AppCallDeclaredMode = "report" | "on"

let lastMode: AppCallDeclaredMode | undefined
let warnedUnreadable = false
/** For tests: forget the last value read. */
export function resetAppCallDeclaredMode(): void {
  lastMode = undefined
  warnedUnreadable = false
}

/**
 * `on` only when the operator wrote it. A file that cannot be read keeps the last value read (`report` if never read); one line
 * says so, once until the file can be read again. An absent file is `report`.
 */
export async function configuredAppCallDeclared(path: string = CONFIG_FILE_PATH()): Promise<AppCallDeclaredMode> {
  const cfg = await readConfigStrict(path)
  if (cfg === "unreadable") {
    if (!warnedUnreadable) {
      warnedUnreadable = true
      console.warn(`[app-call] the config file cannot be read: tools.appCallDeclared stays ${lastMode ?? "report"} until it can`)
    }
    return lastMode ?? "report"
  }
  warnedUnreadable = false
  lastMode = (cfg as { tools?: { appCallDeclared?: unknown } }).tools?.appCallDeclared === "on" ? "on" : "report"
  return lastMode
}

export interface AppCaller {
  appId: string
  proved: boolean
  /** The session the token was made for, when it has one: it stays behind whatever the call starts. */
  origin?: { sessionId: string; proved: boolean }
  /** Every session behind the run the calling tool is a step of, as its token kept them: with or without a session of its own. */
  launchers?: readonly RunLauncher[]
}

export type AppCallerAnswer =
  | { ok: true; caller: AppCaller }
  | { ok: false; errorCode: "token-invalid" | "caller-mismatch" | "caller-missing" | "declaration-refused"; error: string }

/** How many (declared app, target app) pairs are remembered; past it the oldest are forgotten. */
export const DECLARED_PAIRS_MAX = 256
const declared = new Map<string, number>()

/** The declared-only calls counted so far, one entry per pair still remembered. */
export function declaredCallCounts(): Array<{ declaredApp: string; targetApp: string; count: number }> {
  return [...declared].map(([k, count]) => {
    const [declaredApp, targetApp] = k.split("\u0000") as [string, string]
    return { declaredApp, targetApp, count }
  })
}

/** For tests: forget the pairs counted. */
export function resetDeclaredCallCounts(): void {
  declared.clear()
}

const field = (v: string): string => v.replace(/[\s=]+/g, "_").slice(0, 200)

function countDeclared(declaredApp: string, targetApp: string): void {
  const key = `${declaredApp}\u0000${targetApp}`
  const seen = declared.get(key)
  if (seen !== undefined) {
    declared.delete(key)
    declared.set(key, seen + 1)
    return
  }
  if (declared.size >= DECLARED_PAIRS_MAX) declared.delete(declared.keys().next().value as string)
  declared.set(key, 1)
  console.error(`app_call_declared: declaredApp=${field(declaredApp)} targetApp=${field(targetApp)} proved=false`)
}

/**
 * The calling app of one `app_call`. `token` is the raw header value when one was sent (even an empty one: a header that is
 * there is a token to check). `runApp` is the app that owns the workflow whose step makes the call, when there is one.
 */
export function resolveAppCaller(input: {
  token: string | undefined
  declaredApp: string | undefined
  runApp: string | undefined
  targetApp: string
  mode: AppCallDeclaredMode
  now?: number
}): AppCallerAnswer {
  const { declaredApp } = input
  if (input.token !== undefined) {
    const checked = verifyCallToken(input.token, input.now)
    if (!checked.ok) return { ok: false, errorCode: "token-invalid", error: `app_call: ${checked.message}; the call is refused, the declared caller is not used instead.` }
    const { grant } = checked
    if (declaredApp !== undefined && declaredApp !== grant.appId) {
      return { ok: false, errorCode: "caller-mismatch", error: `app_call: callerAppId "${declaredApp}" is not the app of the call token ("${grant.appId}").` }
    }
    return { ok: true, caller: { appId: grant.appId, proved: true, ...(grant.sessionId !== undefined ? { origin: { sessionId: grant.sessionId, proved: grant.sessionProved } } : {}), ...(grant.launchers !== undefined ? { launchers: grant.launchers } : {}) } }
  }
  if (input.runApp !== undefined) {
    if (declaredApp !== undefined && declaredApp !== input.runApp) {
      return { ok: false, errorCode: "caller-mismatch", error: `app_call: callerAppId "${declaredApp}" is not the app this workflow belongs to ("${input.runApp}").` }
    }
    return { ok: true, caller: { appId: input.runApp, proved: true } }
  }
  if (declaredApp === undefined) return { ok: false, errorCode: "caller-missing", error: "app_call: callerAppId is required when the call carries no call token." }
  if (input.mode === "on") {
    return { ok: false, errorCode: "declaration-refused", error: `app_call: the caller "${declaredApp}" is only declared, and the daemon accepts a caller only when its call token proves it.` }
  }
  countDeclared(declaredApp, input.targetApp)
  return { ok: true, caller: { appId: declaredApp, proved: false } }
}

/** The two variables the target app's tools get when an app called: absent otherwise (they are reserved, so a value of the daemon's own environment never stands for a caller). */
export const APP_CALLER_APP_ENV = "AGENTPROTO_CALLER_APP_ID"
export const APP_CALLER_APP_PROVED_ENV = "AGENTPROTO_CALLER_APP_PROVED"

export function callerAppEnv(callerApp: { appId: string; proved: boolean } | undefined): Record<string, string> {
  return callerApp === undefined
    ? {}
    : { [APP_CALLER_APP_ENV]: callerApp.appId, [APP_CALLER_APP_PROVED_ENV]: callerApp.proved ? "1" : "0" }
}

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

/**
 * What one `app_call` runs as: the calling app, and a function that runs the call with the session behind the token added to the
 * sessions behind the run (so the provider's tools are judged for it as if it called them, however deep the chain of apps goes).
 * The session's own explicit refusal of `app_call`, and the rules written for it, are judged first, as if it had called the tool.
 */
export async function appCallVia(input: {
  token: string | undefined
  declaredApp: string | undefined
  targetApp: string
  sessions: Pick<SessionsRegistry, "get">
  args: Record<string, unknown>
}): Promise<{ ok: false; error: string; errorCode: string } | { ok: true; caller: AppCaller; within: <T>(fn: () => Promise<T>) => Promise<T> }> {
  const runApp = currentRunApp()
  // The setting is read only when the declaration is what decides.
  const mode = input.token === undefined && runApp === undefined ? await configuredAppCallDeclared() : "report"
  const answer = resolveAppCaller({ token: input.token, declaredApp: input.declaredApp, runApp, targetApp: input.targetApp, mode })
  if (!answer.ok) return { ok: false, error: answer.error, errorCode: answer.errorCode }
  const { caller } = answer
  const origin = caller.origin
  const context = currentRunLaunchers() ?? []
  // Nobody behind the call (no session of the token, no sessions the token kept, no run around it): nothing to judge or carry.
  if (origin === undefined && (caller.launchers ?? []).length === 0 && context.length === 0) return { ok: true, caller, within: fn => fn() }
  // The session the token was made for is judged as if it called the tool itself: the copy its launchers keep and its line as it is now, together.
  let originNow: RunLauncher | undefined
  if (origin !== undefined) {
    const copy = [...(caller.launchers ?? []), ...context].find(l => l.sessionId === origin.sessionId)
    originNow = refreshedLauncher(copy ?? { ...launcherOf(input.sessions, origin.sessionId), proved: origin.proved }, input.sessions)
    const now = await launchersNow([originNow])
    const explicit = toolDenyRefusal(grantsJudgedFor(originNow, "app_call", now.mode), "app_call", origin.sessionId)
    if (explicit !== undefined) return { ok: false, error: `tool "app_call" is refused to the session that started this run (${origin.sessionId}): ${explicit.reason}`, errorCode: "session-refused" }
    // The written rules, the requests and the action gate: asked once, for the session as it is now when it is there, and as an unidentified caller when it is gone.
    if (input.sessions.get(origin.sessionId) === undefined) {
      const gone = await launcherRefusal({ tool: "app_call", args: input.args, launchers: [originNow], sessions: input.sessions })
      if (gone !== undefined) return { ok: false, error: gone, errorCode: "session-refused" }
    } else {
      const refusals = await callerRefusalsNow(input.sessions.get(origin.sessionId)?.toolDenyGrants, input.sessions, origin.sessionId)
      const refused = await daemonToolRefusalFor({ sessionId: origin.sessionId, denyGrants: refusals.denyGrants, inherited: refusals.inherited }, "app_call", input.args)
      if (refused !== undefined) return { ok: false, error: refused, errorCode: "session-refused" }
    }
  }
  // Every session behind the run the calling tool is a step of stays behind the run this call starts: the ones of the run's context, the ones the token kept, and the token's own session (if it has one).
  const behind: ContextLauncher[] = []
  const add = (l: RunLauncher): void => {
    const i = behind.findIndex(x => x.sessionId === l.sessionId)
    const fresh = refreshedLauncher(i === -1 ? l : mergedLauncher(behind[i]!, l), input.sessions)
    const entry = { ...fresh, gone: input.sessions.get(l.sessionId) === undefined }
    if (i === -1) behind.push(entry)
    else behind[i] = entry
  }
  for (const l of context) add(l)
  for (const l of caller.launchers ?? []) add(l)
  if (origin !== undefined) add({ ...launcherOf(input.sessions, origin.sessionId), proved: origin.proved })
  // The sessions of the run's own context were judged for this call at the door of the step; the others are judged here.
  const judged = behind.filter(l => l.sessionId !== origin?.sessionId && !context.some(c => c.sessionId === l.sessionId))
  const others = judged.length === 0 ? undefined : await launcherRefusal({ tool: "app_call", args: input.args, launchers: judged, sessions: input.sessions })
  if (others !== undefined) return { ok: false, error: others, errorCode: "session-refused" }
  return { ok: true, caller, within: fn => withRunLaunchers(behind, fn) }
}
