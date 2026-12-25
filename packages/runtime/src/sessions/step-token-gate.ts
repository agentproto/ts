/**
 * Whether a workflow step is handed a session token. A step that belongs to an app is not: its own access to the daemon is the
 * one `apps.door` gives it. A step belongs to an app when any one of these facts holds, and in doubt it does.
 */

/** What is known about a step when its session is about to start. */
export interface StepOwnership {
  /** The app boundary the run's sessions are confined to. */
  boundary?: unknown
  /** The owning app's data directory, set for a run an installed app owns. */
  appDataDir?: string | undefined
  /** The app the run is attributed to, whether or not it is still installed. */
  runAppId?: string | undefined
  /** The app that called the run. */
  callerAppId?: string | undefined
  /** The run has no app, but an installed app declares its workflow id or holds its file: whose it is is not clear. */
  appUnclear?: boolean | undefined
  /** The app whose workflow this code runs under, when the daemon is in a step of one. */
  currentRunApp?: string | undefined
  /** The sessions that started the run; `appBoundary` is set for one that is the session of an app. */
  launchers?: readonly { sessionId: string; appBoundary?: string | undefined }[] | undefined
  /** The session the run's steps nest under. */
  parentSessionId?: string | undefined
}

export function stepBelongsToApp(own: StepOwnership, isAppSession: (sessionId: string) => boolean): boolean {
  if (own.boundary !== undefined || own.appDataDir !== undefined) return true
  if (own.runAppId !== undefined || own.callerAppId !== undefined || own.appUnclear === true || own.currentRunApp !== undefined) return true
  if (own.launchers?.some(l => l.appBoundary !== undefined || isAppSession(l.sessionId)) === true) return true
  return own.parentSessionId !== undefined && isAppSession(own.parentSessionId)
}
