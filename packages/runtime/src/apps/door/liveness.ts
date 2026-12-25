/** Whether the program an access was opened for is still there, for the case where it dies and nothing says so. */

const WATCH_MS = 5_000

/** What a started session tells about its program. A harness that starts one per turn tells nothing: its session ends with `close`. */
export interface Program {
  pid?: number | undefined
  isConnected?(): boolean
  onDisconnect?(listener: (err: Error) => void): void
}

export interface Liveness {
  /** True once the program is gone. False while it has not started yet. */
  gone(): boolean
  /** Looks at `program` until it is gone, then says so once. */
  watch(program: Program, onGone: () => void): void
  stop(): void
}

const exited = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return false
  } catch (err) {
    // Not ours to signal: the process is there.
    return (err as NodeJS.ErrnoException).code === "ESRCH"
  }
}

export function createLiveness(watchMs: number = WATCH_MS): Liveness {
  let program: Program | undefined
  let over = false
  let timer: ReturnType<typeof setInterval> | undefined
  const stop = (): void => clearInterval(timer)
  const gone = (): boolean => (over ||= program !== undefined && (program.isConnected?.() === false || (program.pid !== undefined && exited(program.pid))))
  return {
    gone,
    stop,
    watch(started, onGone) {
      program = started
      const end = (): void => { over = true; stop(); onGone() }
      started.onDisconnect?.(end)
      if (over) return
      timer = setInterval(() => { if (gone()) end() }, watchMs)
      timer.unref()
    },
  }
}
