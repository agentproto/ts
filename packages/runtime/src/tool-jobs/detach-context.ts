/**
 * The detach mode a tool call runs under, visible to the handler it calls
 * (docs/design/tool-call-detach.md, section 3.3).
 *
 * The wrapper runs the handler inside `runWithDetachMode`; a tool whose inner
 * limit would otherwise cut a detached call short (an imported MCP call, which
 * stops at the SDK default of 60 s) reads `currentDetachMode()` and raises it.
 * Outside the wrapper (no caller, `never`) the store is empty.
 */

import { AsyncLocalStorage } from "node:async_hooks"

import type { DetachMode } from "./types.js"

/** Inner call timeout of an imported MCP call that may detach, when the import
 *  sets none. The timeout counts time without progress, so a live call keeps going. */
export const DETACHABLE_CALL_TIMEOUT_MS = 30 * 60 * 1_000

export interface DetachCallContext {
  mode: DetachMode
  /** The handler's own abort signal: the request's until the call detaches, then the job's. */
  signal: AbortSignal
  /** The JOB's abort signal: fires only on a cancel of the job (`tool_job_cancel`, session kill, boot
   *  sweep), never on an abort of the request before the call detached. For a tool whose work must go
   *  on when a client gives up early, and stop only when the job is cancelled. */
  jobSignal?: AbortSignal
}

const storage = new AsyncLocalStorage<DetachCallContext>()

export function runWithDetachMode<T>(ctx: DetachCallContext, fn: () => T): T {
  return storage.run(ctx, fn)
}

/** The resolved mode and abort signal of the call being served, undefined outside the wrapper. */
export function currentDetachContext(): DetachCallContext | undefined {
  return storage.getStore()
}
