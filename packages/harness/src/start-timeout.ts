/**
 * Time limit on a harness start.
 *
 * Nothing on the wire bounds a start: a CLI that spawns fine and then never
 * answers the handshake (observed live: blocked in a `git fetch` it runs at
 * startup) leaves `arm.connect()` pending forever, and the caller's spawn with
 * it. One deadline covers the whole exchange `start()` waits on, from the
 * handshake to the optional `/model` control turn.
 */

/**
 * Default limit (ms). Generous on purpose: a first `npx` run downloads the
 * adapter before it can answer. Same value as the runtime's cap on a sandboxed
 * start (`MAX_AGENT_START_TIMEOUT_MS`).
 */
export const DEFAULT_START_TIMEOUT_MS = 300_000

/** Longest delay a Node timer accepts; a larger one fires immediately. */
const MAX_TIMER_MS = 2 ** 31 - 1

/** Refuse a caller's limit a timer cannot honour (the manifest's own is
 *  checked by its schema). */
export function assertStartTimeoutMs(value: number): void {
  if (Number.isInteger(value) && value > 0 && value <= MAX_TIMER_MS) return
  throw new RangeError(`startTimeoutMs must be an integer from 1 to ${MAX_TIMER_MS}, got ${value}`)
}

/** The harness spawned but did not finish starting in time. */
export class HarnessStartTimeoutError extends Error {
  readonly harness: string
  readonly timeoutMs: number
  constructor(harness: string, timeoutMs: number, waitingFor: string) {
    super(
      `agent-cli '${harness}': start timed out after ${timeoutMs}ms waiting for ${waitingFor}; ` +
        `its process tree was stopped`,
    )
    this.name = "HarnessStartTimeoutError"
    this.harness = harness
    this.timeoutMs = timeoutMs
  }
}

export interface StartBudget {
  /** Settle with `step`, or reject once the start's shared deadline passes.
   *  `step` itself is not cancelled: the caller tears the harness down. */
  within<T>(step: Promise<T>, waitingFor: string): Promise<T>
}

/** Start the clock for one harness start. */
export function createStartBudget(harness: string, timeoutMs: number): StartBudget {
  const deadline = Date.now() + timeoutMs
  return {
    async within(step, waitingFor) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const expired = new Promise<never>((_, reject) => {
        const left = Math.min(Math.max(deadline - Date.now(), 0), MAX_TIMER_MS)
        timer = setTimeout(
          () => reject(new HarnessStartTimeoutError(harness, timeoutMs, waitingFor)),
          left,
        )
      })
      try {
        return await Promise.race([step, expired])
      } finally {
        clearTimeout(timer)
      }
    },
  }
}
