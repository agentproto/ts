/** Runs jobs one at a time, in the order they were given. A failed job does not stop the next one. */
export type Serial = <T>(job: () => Promise<T>) => Promise<T>

export function createSerial(): Serial {
  let tail: Promise<unknown> = Promise.resolve()
  return job => {
    const run = tail.then(job)
    tail = run.catch(() => {})
    return run
  }
}
