/**
 * Two optional seams of an app tool call, for a caller whose access is not the daemon's own. A call that supplies neither
 * behaves as before.
 *
 * The two go together for a caller that can lose its access: an imported tool is refused when a re-check is supplied with
 * no identity, because the imported-call guard could then ask a human by itself, after the re-check.
 *
 * Limit: the seams follow the call itself. A daemon tool that STARTS other work (an app or workflow run, a routine, a cron
 * job, an app call) hands neither of them to what it starts, and a daemon tool that uses an import of its own (a browser
 * tool, a screencast frame, a message send) does not carry the subject.
 */

import { DAEMON_TOOL_NAMES } from "../tools/daemon-tool-names.generated.js"
import { exposedTargetOf } from "../tool-jobs/exposed-targets.js"
import { exposedToolNamesOf } from "../tools/exposed-tools-policy.js"
import { LINK_REFUSED_HOST_TOOLS } from "./imported-link-gate.js"
import type { AppRegistry } from "./registry.js"

/** Undefined to go on, else a fixed word saying why this caller may no longer run anything. */
export type RecheckBeforeRun = () => Promise<string | undefined>

export interface AppCallSeams {
  /**
   * Asked once a person's yes was used for the call (waited for, or already held): the caller's access may have been
   * withdrawn while the call waited. A refusal or a throw and nothing runs (`access_withdrawn`); the yes is spent all
   * the same. A call stopped meanwhile ends without waiting for the answer.
   *
   * It is the last step this module's caller awaits before handing the call over. For a bundled tool that is the run
   * itself; an imported tool still connects to its server after it, and a daemon tool still reaches the in-process server.
   */
  recheckBeforeRun?: RecheckBeforeRun
  /** The owner's page: the recheck also runs right before a call nobody had to say yes to. Every other caller keeps the recheck after a yes alone. */
  recheckEveryRun?: true
  /**
   * The identity the imported-call guard judges an imported tool for, without making the app's own tools judged as an
   * unidentified caller. What would ask a human is refused, and so is `x-client-resolve`. `unidentifiedCaller`, when
   * also given, wins. Required, unless `unidentifiedCaller` is given, for an imported tool under `recheckBeforeRun`.
   */
  importedCallSubject?: string
}

export class AccessWithdrawnError extends Error {
  readonly errorCode = "access_withdrawn"
  constructor(message: string) {
    super(message)
    this.name = "AccessWithdrawnError"
  }
}

/**
 * Why a call that carries a seam must not be handed to the daemon tool `tool`, or undefined. Four kinds of name reach an
 * import or an app tool again without the seams: the host tools that call an import by name, `app_module_call` (it runs a
 * module's tool itself; refused whatever the role, its arguments are not read), `created_tool_call` (it uses a yes itself,
 * then runs the tool), and the MCP name (`<prefix>_<name>`) an installed app's `exposes.tools` entry is served under. The
 * names come from the installed apps, without which nothing is handed over, and from every name registered in this
 * process: a cached server can still serve one an app update has since renamed.
 */
export function seamRefusal(tool: string, seams: AppCallSeams, apps: Pick<AppRegistry, "listApps"> | undefined): string | undefined {
  if (seams.recheckBeforeRun === undefined && seams.importedCallSubject === undefined) return undefined
  const refused = (why: string): string => `app_tool_call: tool "${tool}" ${why}; refused.`
  if (LINK_REFUSED_HOST_TOOLS.has(tool)) return refused("calls an import without this call's checks")
  if (tool === "app_module_call") return refused("runs a module's tool without this call's checks")
  if (tool === "created_tool_call") return refused("uses a yes of its own and runs a tool without this call's checks")
  let exposed: boolean
  try {
    // A name a daemon tool already has is never served for an app: the daemon tool is what runs.
    exposed = !(DAEMON_TOOL_NAMES as readonly string[]).includes(tool) && (exposedTargetOf(tool) !== undefined || apps!.listApps().some(app => exposedToolNamesOf(app).includes(tool)))
  } catch {
    return refused("cannot be told apart from an app's exposed tool")
  }
  return exposed ? refused("is an app's exposed tool, which would run without this call's checks") : undefined
}

/** Why this imported call must not be made: a re-check with no identity would leave the guard free to ask a human after it. */
export function unnamedImportRefusal(tool: string, seams: AppCallSeams & { unidentifiedCaller?: string }): string | undefined {
  if (seams.recheckBeforeRun === undefined || (seams.unidentifiedCaller ?? seams.importedCallSubject) !== undefined) return undefined
  return `app_tool_call: imported tool "${tool}" needs the caller's identity along with its access re-check; refused.`
}

/**
 * Why a call that carries a seam must not start at all: it names an identity that is blank. That is the caller's mistake,
 * and going on would judge the call as someone else's: the proxy drops an empty string on the way to the imported-call
 * guard, which then sees the operator. Without a seam `unidentifiedCaller` is read as it always was.
 */
export function blankIdentityRefusal(tool: string, seams: AppCallSeams & { unidentifiedCaller?: string }): string | undefined {
  if (seams.recheckBeforeRun === undefined && seams.importedCallSubject === undefined) return undefined
  const blank = [seams.importedCallSubject, seams.unidentifiedCaller].some(identity => identity !== undefined && identity.trim() === "")
  return blank ? `app_tool_call: tool "${tool}" was called with a blank caller identity; refused.` : undefined
}

const stopped = (): Error => new Error("approval cancelled; tool was not executed")

/** The re-check's answer, or a throw as soon as the call is stopped, whether or not the re-check ever answers. */
async function answerOf(recheck: RecheckBeforeRun, signal: AbortSignal | undefined): Promise<string | undefined> {
  if (signal?.aborted) throw stopped()
  let onAbort = (): void => {}
  const abort = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(stopped())
    signal?.addEventListener("abort", onAbort, { once: true })
  })
  try {
    // `race` keeps a handler on the re-check, so a late rejection is not an unhandled one.
    return await Promise.race([Promise.resolve().then(recheck), abort])
  } finally {
    signal?.removeEventListener("abort", onAbort)
  }
}

/**
 * Throws when the call may no longer run: the re-check refused or failed, or the call was stopped while it was asked.
 * Without a re-check it does nothing, the signal included: a daemon tool stopped while its card waited still runs after a
 * late yes, as a page call does when its tab is closed, and a call without the seams is unchanged.
 */
export async function recheckBeforeRunning(recheck: RecheckBeforeRun | undefined, signal: AbortSignal | undefined): Promise<void> {
  if (recheck === undefined) return
  let refusal: string | undefined
  try {
    refusal = await answerOf(recheck, signal)
  } catch {
    if (signal?.aborted) throw stopped()
    // The error's own text is not passed on: it describes the host, not the call.
    throw new AccessWithdrawnError("the access could not be checked again; tool was not executed")
  }
  if (refusal !== undefined) throw new AccessWithdrawnError(`access withdrawn (${refusal}); tool was not executed`)
  if (signal?.aborted) throw stopped()
}

/** The owner's page only: what an imported call runs right before it is sent, so access withdrawn while it connects stops it. */
export type ImportedCallGate = { recheck: (signal?: AbortSignal) => Promise<void>; signal?: AbortSignal }
export const importedCallGateOf = (seams: Pick<AppCallSeams, "recheckBeforeRun" | "recheckEveryRun"> & { signal?: AbortSignal | undefined }): [ImportedCallGate] | [] =>
  seams.recheckEveryRun ? [{ recheck: signal => recheckBeforeRunning(seams.recheckBeforeRun, signal), ...(seams.signal ? { signal: seams.signal } : {}) }] : []
