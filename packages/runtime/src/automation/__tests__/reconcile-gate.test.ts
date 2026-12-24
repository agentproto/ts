import { describe, expect, it } from "vitest"
import { createReconcileGate, type ReconcileRequest } from "../routine-owners/reconcile-gate.js"

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe("createReconcileGate", () => {
  it("a rejection of the active pass reaches queued waiters only through their own run, and the next call runs", async () => {
    const first = deferred<string>()
    const calls: Array<ReconcileRequest | undefined> = []
    const gate = createReconcileGate<string>(opts => {
      calls.push(opts)
      return calls.length === 1 ? first.promise : Promise.resolve("replay")
    })
    const a = gate()
    const b = gate()
    first.reject(new Error("boom"))
    await expect(a).rejects.toThrow("boom")
    // The queued waiter still gets its replay.
    await expect(b).resolves.toBe("replay")
    await expect(gate()).resolves.toBe("replay")
    expect(calls).toHaveLength(3)
  })

  it("a rejection of the replay reaches every queued waiter, and the next call runs", async () => {
    let n = 0
    const first = deferred<string>()
    const gate = createReconcileGate<string>(() => {
      n++
      if (n === 1) return first.promise
      return n === 2 ? Promise.reject(new Error("replay failed")) : Promise.resolve("ok")
    })
    const a = gate()
    const b = gate()
    const c = gate()
    first.resolve("first")
    await expect(a).resolves.toBe("first")
    await expect(b).rejects.toThrow("replay failed")
    await expect(c).rejects.toThrow("replay failed")
    await expect(gate()).resolves.toBe("ok")
  })

  it("skip followed by no-skip replays with onReconciled; skip only keeps skipping", async () => {
    const first = deferred<string>()
    const seen: Array<ReconcileRequest | undefined> = []
    const gate = createReconcileGate<string>(opts => {
      seen.push(opts)
      return seen.length === 1 ? first.promise : Promise.resolve("r")
    })
    const a = gate({ skipOnReconciled: true })
    const b = gate({ skipOnReconciled: true })
    const c = gate()
    first.resolve("x")
    await Promise.all([a, b, c])
    expect(seen[1]).toBeUndefined()

    const second = deferred<string>()
    const seen2: Array<ReconcileRequest | undefined> = []
    const gate2 = createReconcileGate<string>(opts => {
      seen2.push(opts)
      return seen2.length === 1 ? second.promise : Promise.resolve("r")
    })
    const d = gate2()
    const e = gate2({ skipOnReconciled: true })
    second.resolve("x")
    await Promise.all([d, e])
    expect(seen2[1]).toEqual({ skipOnReconciled: true })
  })

  it("coalesced requests run the pass, hence onReconciled, exactly once", async () => {
    const first = deferred<string>()
    let runs = 0
    const gate = createReconcileGate<string>(() => {
      runs++
      return runs === 1 ? first.promise : Promise.resolve("r")
    })
    const all = [gate(), gate(), gate(), gate()]
    first.resolve("x")
    await Promise.all(all)
    expect(runs).toBe(2)
  })
})
