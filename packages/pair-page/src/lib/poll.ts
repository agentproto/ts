/**
 * The status page's worker poll interval. `stop()` clears the interval so a
 * page that handed off (or is showing the stuck view) stops asking the worker
 * for its state.
 */

export interface Poller {
  start(tick: () => void): void
  stop(): void
  readonly running: boolean
}

export function createPoller(intervalMs: number): Poller {
  let timer: ReturnType<typeof setInterval> | null = null
  return {
    start(tick) {
      if (timer !== null) return
      timer = setInterval(tick, intervalMs)
    },
    stop() {
      if (timer !== null) {
        clearInterval(timer)
        timer = null
      }
    },
    get running() {
      return timer !== null
    },
  }
}
