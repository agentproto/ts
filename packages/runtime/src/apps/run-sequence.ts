/**
 * The one-at-a-time `app_run` sequence: the terminal poll and the loop that spawns each agent
 * after the previous one ended. Split out of `tools.ts` so the loop can honour the abort signal of
 * a detached call (docs/design/tool-call-detach.md, section 3.2).
 */

/** Session statuses after which a sequential run can advance. `undefined` (gone) counts as terminal. */
const TERMINAL_SESSION_STATUSES = new Set(["exited", "killed", "error"])

export function isSessionTerminal(status: string | undefined): boolean {
  return status === undefined || TERMINAL_SESSION_STATUSES.has(status)
}

/** Bounded poll for one spawned session to reach a terminal status (or disappear from the
 *  registry). Capped at `MAX_SEQUENTIAL_POLLS` so a hung session cannot stall a run for ever (the
 *  run then falls back to app_status's lazy reconciliation). An abort ends it at once, sleep included. */
const SEQUENTIAL_POLL_INTERVAL_MS = 2_000
const MAX_SEQUENTIAL_POLLS = 60

export async function waitForSessionTerminal(
  registry: { get(id: string): { status?: string } | undefined },
  sessionId: string,
  signal?: AbortSignal,
): Promise<void> {
  for (let attempt = 0; attempt < MAX_SEQUENTIAL_POLLS; attempt++) {
    if (signal?.aborted || isSessionTerminal(registry.get(sessionId)?.status)) return
    await new Promise<void>(resolve => {
      const done = (): void => {
        clearTimeout(timer)
        signal?.removeEventListener("abort", done)
        resolve()
      }
      const timer = setTimeout(done, SEQUENTIAL_POLL_INTERVAL_MS)
      signal?.addEventListener("abort", done, { once: true })
    })
  }
}

/** Settles when `work` does, or at once when `signal` fires (the work is then left to finish alone). */
function raceAbort(work: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (!signal) return work
  if (signal.aborted) {
    work.catch(() => undefined) // left to finish alone: its failure is nobody's to handle
    return Promise.resolve()
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => resolve()
    signal.addEventListener("abort", onAbort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort))
  })
}

export interface SequenceSpawned {
  agentId: string
  sessionId: string
}

/**
 * Spawn `sequence` one agent at a time, waiting for each to end before the next. Spawned sessions
 * are pushed to `sessions` as they appear. When `signal` fires, no further agent is spawned and the
 * wait ends at once; the session already running is left alone. Returns whether it was cut short.
 */
export async function runSequentially(input: {
  sequence: readonly string[]
  spawnOne: (agentId: string) => Promise<SequenceSpawned | null>
  waitForTerminal: (sessionId: string, signal?: AbortSignal) => Promise<void>
  sessions: SequenceSpawned[]
  signal?: AbortSignal
}): Promise<{ aborted: boolean }> {
  const { signal } = input
  for (const agentId of input.sequence) {
    if (signal?.aborted) return { aborted: true }
    const spawned = await input.spawnOne(agentId)
    if (!spawned) continue
    input.sessions.push(spawned)
    await raceAbort(input.waitForTerminal(spawned.sessionId, signal), signal)
    if (signal?.aborted) return { aborted: true }
  }
  return { aborted: false }
}

/** How a synchronous sequence ends its run record: cancelled when cut short, else by its errors. */
export function sequenceEnd(
  errors: ReadonlyArray<{ agentId: string; error: string }>,
  aborted: boolean,
  spawned: number,
  total: number,
): { status: "succeeded" | "failed" | "cancelled"; error?: string } {
  const joined = errors.map(e => `${e.agentId}: ${e.error}`).join("; ")
  if (aborted) {
    const note = `sequence cancelled after ${spawned} of ${total} agents were spawned`
    return { status: "cancelled", error: joined ? `${note}; ${joined}` : note }
  }
  return errors.length > 0 ? { status: "failed", error: joined } : { status: "succeeded" }
}
