/**
 * In-run retry of a failed cron action: the `retry` setting of a job, its
 * validation, and the runner that waits between attempts. A scheduler
 * shutdown wakes every pending wait and stops further attempts.
 */

/**
 * In-run retry of a failed action. When a `tool` or `command` action throws
 * or reports a failure, it is run again up to `attempts` more times, waiting
 * `delayMs` before each one. The run is recorded once, with the last attempt's
 * outcome, so a transient failure that a retry clears never counts toward
 * `maxConsecutiveFailures`. Ignored for `agent` and `prompt-session` actions:
 * re-running those could start a second session.
 */
export interface CronRetry {
  attempts: number
  delayMs: number
}

export function normalizeCronRetry(value: unknown): CronRetry | undefined {
  if (value === undefined || value === null) return undefined
  const v = value as Partial<CronRetry>
  if (
    typeof v !== "object" ||
    !Number.isInteger(v.attempts) ||
    (v.attempts as number) < 1 ||
    (v.attempts as number) > 5 ||
    typeof v.delayMs !== "number" ||
    !Number.isFinite(v.delayMs) ||
    v.delayMs < 0 ||
    v.delayMs > 3_600_000
  )
    throw new Error("cron retry must be {attempts: integer 1-5, delayMs: 0-3600000}")
  return { attempts: v.attempts as number, delayMs: v.delayMs }
}

/** The retry a job's action honours: only `tool` and `command` actions are re-run. */
export function retryOf(job: { action: { kind: string }; retry?: CronRetry }): CronRetry | undefined {
  return job.action.kind === "tool" || job.action.kind === "command" ? job.retry : undefined
}

export interface CronRetryRunner {
  /** `execute`, re-run per `retry` while it throws. The caller's run lease is held across the waits. */
  run<T>(retry: CronRetry | undefined, execute: (attempt: number) => Promise<T>): Promise<T>
  /** Wake every pending wait and refuse further attempts. */
  close(): void
}

export function createCronRetryRunner(): CronRetryRunner {
  const waits = new Set<() => void>()
  let closed = false
  return {
    async run(retry, execute) {
      for (let attempt = 0; ; attempt++) {
        try {
          return await execute(attempt)
        } catch (err) {
          // Shut down before the wait is even registered: nothing would wake it.
          if (!retry || attempt >= retry.attempts || closed) throw err
          await new Promise<void>(resolve => {
            const done = (): void => {
              clearTimeout(timer)
              waits.delete(done)
              resolve()
            }
            const timer = setTimeout(done, retry.delayMs)
            timer.unref?.()
            waits.add(done)
          })
          // Shut down during the wait: report the failure, do not run again.
          if (closed) throw err
        }
      }
    },
    close() {
      closed = true
      for (const wake of [...waits]) wake()
    },
  }
}
