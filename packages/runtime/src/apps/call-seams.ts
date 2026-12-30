/**
 * Two optional seams of an app tool call, for a caller whose access is not the daemon's own. A call that supplies neither
 * behaves as before.
 */

/** Undefined to go on, else a fixed word saying why this caller may no longer run anything. */
export type RecheckBeforeRun = () => Promise<string | undefined>

export interface AppCallSeams {
  /**
   * Asked once a person's yes was used for the call (waited for, or already held), as the last awaited step before the
   * tool runs: the caller's access may have been withdrawn while the call waited. A refusal or a throw and nothing runs
   * (`access_withdrawn`); the yes is spent all the same.
   */
  recheckBeforeRun?: RecheckBeforeRun
  /**
   * The identity the imported-call guard judges an imported tool for, without making the app's own tools judged as an
   * unidentified caller. What would ask a human is refused, and so is `x-client-resolve`. `unidentifiedCaller`, when
   * also given, wins.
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

/** Throws when the call may no longer run: the re-check refused or failed, or the call was stopped while it was asked. */
export async function recheckBeforeRunning(recheck: RecheckBeforeRun | undefined, signal: AbortSignal | undefined): Promise<void> {
  if (recheck === undefined) return
  let refusal: string | undefined
  try {
    refusal = await recheck()
  } catch {
    // The error's own text is not passed on: it describes the host, not the call.
    throw new AccessWithdrawnError("the access could not be checked again; tool was not executed")
  }
  if (refusal !== undefined) throw new AccessWithdrawnError(`access withdrawn (${refusal}); tool was not executed`)
  if (signal?.aborted) throw new Error("approval cancelled; tool was not executed")
}
