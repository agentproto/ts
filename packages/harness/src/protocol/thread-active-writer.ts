/**
 * Codex allows one writer per thread. A stopped codex process keeps that slot
 * for a few seconds, so a `session/load` sent right after the previous process
 * was stopped is refused although nobody uses the thread any more. The refusal
 * is structured (`data.reason`), and the same request succeeds once the slot
 * is released, with the conversation intact.
 */

const THREAD_ACTIVE_WRITER = "thread_active_writer"

/** Total time a resume waits for the previous writer to go away. */
const ACTIVE_WRITER_RETRY_WINDOW_MS = 20_000
const ACTIVE_WRITER_RETRY_DELAY_MS = 1_000

/**
 * True when `err`, or an error it wraps through `cause` (the driver re-wraps a
 * spawn failure to add the child's stderr), carries the structured refusal.
 * Never looks at the message text.
 */
export function isThreadActiveWriterError(err: unknown): boolean {
  const seen = new Set<unknown>()
  let current = err
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current)
    const { data, cause } = current as { data?: unknown; cause?: unknown }
    if (
      typeof data === "object" &&
      data !== null &&
      (data as { reason?: unknown }).reason === THREAD_ACTIVE_WRITER
    ) {
      return true
    }
    current = cause
  }
  return false
}

/** Resolves after `ms`, or as soon as `signal` aborts. */
function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener("abort", done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener("abort", done, { once: true })
  })
}

/**
 * Run `load`, repeating it only while it is refused because the thread still
 * has an active writer, for at most {@link ACTIVE_WRITER_RETRY_WINDOW_MS}. Any
 * other error propagates at once.
 *
 * If the connection drops during the wait, the refusal is what gets reported:
 * a bare "connection closed" would tell the host that the conversation cannot
 * be restored, and hosts answer that with a blank session.
 */
export async function loadWhenWriterReleased<T>(
  load: () => Promise<T>,
  opts: { sessionId: string; signal: AbortSignal; isConnected: () => boolean },
): Promise<T> {
  const startedAt = Date.now()
  let refusal: unknown
  for (;;) {
    try {
      return await load()
    } catch (err) {
      if (isThreadActiveWriterError(err)) refusal = err
      else if (refusal === undefined || opts.isConnected()) throw err
    }
    const elapsed = Date.now() - startedAt
    if (
      elapsed + ACTIVE_WRITER_RETRY_DELAY_MS > ACTIVE_WRITER_RETRY_WINDOW_MS ||
      opts.signal.aborted ||
      !opts.isConnected()
    ) {
      throw stillInUseError(refusal, opts.sessionId, elapsed)
    }
    await delay(ACTIVE_WRITER_RETRY_DELAY_MS, opts.signal)
  }
}

function stillInUseError(refusal: unknown, sessionId: string, elapsedMs: number): Error {
  const { code, data } = refusal as { code?: unknown; data?: unknown }
  return Object.assign(
    new Error(
      `Session ${sessionId} is still open in another client after waiting ` +
        `${Math.round(elapsedMs / 1000)}s. Its conversation is intact: close it there, ` +
        `then resume again.`,
      { cause: refusal },
    ),
    { ...(typeof code === "number" ? { code } : {}), data },
  )
}
