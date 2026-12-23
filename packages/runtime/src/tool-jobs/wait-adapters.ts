/**
 * Wait adapters (docs/design/tool-call-detach.md, section 5).
 *
 * A tool whose whole job is to wait registers an adapter next to its handler.
 * At the detach threshold the wrapper does not keep the blocking handler alive:
 * it asks the adapter to arm a subscription (`subscribe`), releases the
 * blocking wait, and lets the event path settle the job through the
 * {@link ToolJobHandle}.
 *
 * Rules every adapter follows:
 *
 * 1. One MCP server is built per connection, so a tool's registration runs
 *    again and again and the LAST adapter registered serves every connection.
 *    An adapter must use only process-level dependencies, and take the caller
 *    ONLY from `job.callerSessionId`, never from the closure of its
 *    registration.
 * 2. `subscribe` arms its subscription synchronously, before its first
 *    `await`. The wrapper calls `subscribe` and then releases the blocking
 *    wait in the same synchronous step, so no event falls between the two.
 * 3. Release: the wrapper aborts the handler's `extra.signal` with a
 *    {@link WaitReleasedError}. A handler that is released with nothing to
 *    return must THROW the signal's reason. Any value it returns instead is a
 *    genuine result (the event won the race): it settles the job and the
 *    subscription is dropped. That is how a message already consumed by the
 *    waiter is never lost.
 * 4. `unsubscribe` is called exactly once per successful or failed
 *    `subscribe`, on every way the job ends other than the daemon stopping:
 *    settled by the adapter, genuine handler result, cancel, session kill,
 *    expiry. It must be idempotent and must not throw (the wrapper catches
 *    anyway).
 * 5. An adapter arms everything before its first `await`, and arms nothing
 *    after it: `unsubscribe` does not wait for the promise of `subscribe`, so
 *    it may already have run. A `subscribe` that rejects only fails the job.
 *    A `settle` or `timeOut` called inside `subscribe` leads to `unsubscribe`
 *    after the synchronous part of `subscribe` returned.
 * 6. The caller can change while a job runs (its row is superseded and the job moves to the
 *    successor). Read `job.callerSessionId` at the moment of use, in listeners and timers too, never
 *    a copy taken in `subscribe`. Anything stored OUTSIDE the process-local closure under the caller's
 *    id (a persisted wake target) is re-pointed by the optional `retarget(job, fromSessionId)`.
 */

/** What an adapter holds on to for one converted wait. */
export interface ToolJobHandle {
  readonly jobId: string
  readonly callerSessionId: string
  /** Fires on cancel, session kill and expiry. */
  readonly signal: AbortSignal
  /** Settle the job `done` with this tool result (the shape the tool normally returns). First call wins. */
  settle(result: unknown): void
  /** Settle the job `failed`. */
  fail(error: unknown): void
  /** Settle the job `timed-out`; `reason` is the text of the report. */
  timeOut(reason?: string): void
}

export interface WaitDetachAdapter<Args = Record<string, unknown>> {
  /** Called at the threshold with the call's arguments (without `detach`): arm the wake, synchronously. */
  subscribe(args: Args, job: ToolJobHandle): Promise<void>
  /**
   * Optional. Asked at the threshold (also for `always`), in the same synchronous step as the
   * conversion, with the call's arguments and the caller. False means nothing will ever wake the
   * caller (no event can come): the call stays synchronous and answers exactly as it would without
   * detach, with no job, no subscription and no cap note. Absent or true: the call converts. A throw
   * counts as false.
   */
  canDetach?(args: Args, callerSessionId: string): boolean
  /** Called once when the job ends (settle, cancel, session kill, expiry). Idempotent, never throws. */
  unsubscribe(job: ToolJobHandle): Promise<void>
  /**
   * Optional. The caller's row was superseded (restart, migrate, continue-fresh) and the job moved to
   * its successor: `job.callerSessionId` already reads the new caller; `fromSessionId` is the old one.
   * Re-point anything stored under the old id (a persisted wake target). Called at most once per move,
   * only while the job runs; may be async; a throw or rejection is ignored.
   */
  retarget?(job: ToolJobHandle, fromSessionId: string): void | Promise<void>
}

/** The reason of the abort the wrapper sends to a handler it releases. */
export class WaitReleasedError extends Error {
  constructor(message = "wait released: the call was converted to a subscription") {
    super(message)
    this.name = "WaitReleasedError"
  }
}

/** True when `signal` was aborted with a {@link WaitReleasedError}. */
export function isWaitRelease(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true && signal.reason instanceof WaitReleasedError
}

// Module scope on purpose: the daemon builds one MCP server per connection.
interface Registration {
  readonly adapter: WaitDetachAdapter<never>
}
const adapters = new Map<string, Registration>()

/**
 * Register the adapter of a tool. Registering the same tool again replaces the
 * previous adapter. The returned function removes THIS registration only: it
 * does nothing when a later registration replaced it.
 */
export function registerWaitAdapter<Args>(tool: string, adapter: WaitDetachAdapter<Args>): () => void {
  // One token per registration: the same adapter object registered twice is two registrations.
  const registration: Registration = { adapter }
  adapters.set(tool, registration)
  return () => {
    if (adapters.get(tool) === registration) adapters.delete(tool)
  }
}

/** The adapter registered for `tool`, if any. */
export function waitAdapterOf(tool: string): WaitDetachAdapter | undefined {
  const found = adapters.get(tool)?.adapter
  if (!found) return undefined
  return {
    subscribe: (args, job) => found.subscribe(args as never, job),
    unsubscribe: job => found.unsubscribe(job),
    ...(found.retarget ? { retarget: (job, from) => found.retarget!(job, from) } : {}),
    ...(found.canDetach ? { canDetach: (args, caller) => found.canDetach!(args as never, caller) } : {}),
  }
}
