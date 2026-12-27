/**
 * The single batch poller for the whole daemon.
 *
 * It only runs while at least one batch job is open. Ticks never overlap: a
 * slow provider call delays the next tick instead of stacking one per job.
 * Network errors are swallowed here (the service retries on the next tick
 * without changing a job's state).
 */

export const DEFAULT_BATCH_POLL_INTERVAL_MS = 15_000

export class BatchPoller {
  private timer: ReturnType<typeof setInterval> | undefined
  private inFlight = false

  constructor(
    private readonly tick: () => Promise<void>,
    private readonly intervalMs: number = DEFAULT_BATCH_POLL_INTERVAL_MS,
  ) {}

  /** Start or stop the interval according to whether any job is open. */
  setActive(active: boolean): void {
    if (active) {
      if (this.timer !== undefined) return
      this.timer = setInterval(() => {
        void this.runTick()
      }, this.intervalMs)
      this.timer.unref?.()
    } else if (this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }

  get active(): boolean {
    return this.timer !== undefined
  }

  stop(): void {
    this.setActive(false)
  }

  private async runTick(): Promise<void> {
    if (this.inFlight) return
    this.inFlight = true
    try {
      await this.tick()
    } catch {
      // A transient provider/network failure is retried on the next tick.
    } finally {
      this.inFlight = false
    }
  }
}
