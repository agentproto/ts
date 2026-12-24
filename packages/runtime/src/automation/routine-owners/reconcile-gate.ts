/**
 * Runs one reconcile at a time. A request that arrives during a pass is not
 * run alongside it: it is replayed once, after it, and every request that
 * arrived meanwhile shares that single replay (and its result). The replay runs
 * the `onReconciled` side effects if any of the coalesced requests wanted them.
 *
 * Known limit: a pass that never settles (for example a hung `onReconciled`)
 * blocks every later reconcile, the periodic one included. There is no timeout
 * in this gate.
 */

export interface ReconcileRequest {
  skipOnReconciled?: boolean
}

export function createReconcileGate<R>(run: (opts?: ReconcileRequest) => Promise<R>): (opts?: ReconcileRequest) => Promise<R> {
  let active = false
  let queued: { skip: boolean; promise: Promise<R>; resolve: (r: R) => void; reject: (e: unknown) => void } | null = null

  const start = (opts?: ReconcileRequest): Promise<R> => {
    active = true
    const p = run(opts)
    const settle = (): void => {
      active = false
      const next = queued
      queued = null
      if (next) start(next.skip ? { skipOnReconciled: true } : undefined).then(next.resolve, next.reject)
    }
    p.then(settle, settle)
    return p
  }

  return opts => {
    if (!active) return start(opts)
    if (queued) {
      if (opts?.skipOnReconciled !== true) queued.skip = false
      return queued.promise
    }
    let resolve!: (r: R) => void
    let reject!: (e: unknown) => void
    const promise = new Promise<R>((res, rej) => {
      resolve = res
      reject = rej
    })
    queued = { skip: opts?.skipOnReconciled === true, promise, resolve, reject }
    return promise
  }
}
