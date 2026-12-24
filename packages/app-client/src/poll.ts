/**
 * `poll()` — run an async function on a repeating schedule, and stop hitting
 * the daemon while the panel is hidden.
 *
 * Runs are sequential: the next one is scheduled only after the previous one
 * settles, so a slow daemon never stacks requests. While
 * `document.visibilityState === "hidden"` no timer is armed; when the page
 * becomes visible again `fn` runs immediately and the schedule resumes.
 */

export interface PollBackoff {
  /** Multiplier applied to the delay after each consecutive failure. Default 2. */
  factor?: number
  /** Upper bound for the delay while backing off, in ms. Default 60 000. */
  maxMs?: number
}

export interface PollOptions {
  /** Delay between the end of one run and the start of the next. A function
   *  is read before every wait, so the cadence can follow the app's state. */
  intervalMs: number | (() => number)
  /** Stop polling while the document is hidden. Default true. */
  pauseWhenHidden?: boolean
  /** Aborting stops the poll, same as calling the returned `stop()`. */
  signal?: AbortSignal
  /** Lengthen the delay after `fn` throws or rejects; reset on success. Off by default. */
  backoff?: PollBackoff | boolean
  /** Run `fn` once right away instead of waiting one interval. Default false. */
  immediate?: boolean
}

/** Starts polling and returns `stop()`. Errors from `fn` never escape: they
 *  only feed the backoff. */
export function poll(fn: (signal: AbortSignal) => unknown, opts: PollOptions): () => void {
  const pauseWhenHidden = opts.pauseWhenHidden ?? true
  const backoff = opts.backoff === true ? {} : opts.backoff || null
  const factor = backoff?.factor ?? 2
  const maxMs = backoff?.maxMs ?? 60_000
  const ctrl = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let running = false
  let failures = 0
  let stopped = false

  const hidden = (): boolean =>
    pauseWhenHidden && typeof document !== "undefined" && document.visibilityState === "hidden"

  const delay = (): number => {
    const base = typeof opts.intervalMs === "function" ? opts.intervalMs() : opts.intervalMs
    if (!backoff || failures === 0) return base
    return Math.min(maxMs, base * Math.pow(factor, failures))
  }

  const clear = (): void => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }

  const schedule = (): void => {
    clear()
    if (stopped || running || hidden()) return
    timer = setTimeout(run, delay())
  }

  async function run(): Promise<void> {
    timer = undefined
    if (stopped || running) return
    running = true
    try {
      await fn(ctrl.signal)
      failures = 0
    } catch {
      failures++
    } finally {
      running = false
    }
    schedule()
  }

  const onVisibility = (): void => {
    if (stopped) return
    if (hidden()) clear()
    else if (!running) {
      clear()
      void run()
    }
  }

  const stop = (): void => {
    if (stopped) return
    stopped = true
    clear()
    ctrl.abort()
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility)
    opts.signal?.removeEventListener("abort", stop)
  }

  if (opts.signal?.aborted) {
    stopped = true
    return stop
  }
  opts.signal?.addEventListener("abort", stop, { once: true })
  if (pauseWhenHidden && typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibility)
  }
  if (opts.immediate && !hidden()) void run()
  else schedule()
  return stop
}
