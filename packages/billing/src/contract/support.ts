/**
 * Store wrappers the contract cases use to simulate a store whose write can
 * lose its acknowledgement: the write lands (or not), then the call throws.
 *
 * `flaky` cuts at `commit` (the two-commit path of a transfer); `flakyUnit`
 * cuts at `withAccount` (the per-account unit of STORE-CONC): the ambiguous
 * outcome of a unit lives at its boundary, where the whole read-compute-write
 * is one transaction and a commit that half-lands is no longer a state an
 * adapter can be in.
 */
import type { WalletEvent } from "@agentproto/wallet"
import type { StoragePort } from "@agentproto/wallet/ports"

export interface FlakyMode {
  failNext: "none" | "applied" | "dropped"
}

/** A journal whose `commit` can lose its acknowledgement: the write lands (or not), then the call throws. */
export function flaky(inner: StoragePort, mode: FlakyMode): StoragePort {
  return new Proxy(inner, {
    get(target, prop, recv) {
      if (prop !== "commit") return Reflect.get(target, prop, recv)
      return async (accountId: string, events: WalletEvent[]) => {
        const m = mode.failNext
        if (m === "none") return target.commit(accountId, events)
        mode.failNext = "none"
        if (m === "applied") await target.commit(accountId, events)
        throw new Error("commit outcome unknown")
      }
    },
  })
}

/** A journal whose unit can lose its acknowledgement: the unit lands (or not), then the call throws. */
export function flakyUnit(inner: StoragePort, mode: FlakyMode): StoragePort {
  return new Proxy(inner, {
    get(target, prop, recv) {
      if (prop !== "withAccount") return Reflect.get(target, prop, recv)
      return async (accountId: string, unit: () => Promise<unknown>) => {
        const m = mode.failNext
        if (m === "none") return target.withAccount(accountId, unit)
        mode.failNext = "none"
        if (m === "dropped") return target.withAccount(accountId, async () => {
          throw new Error("commit outcome unknown")
        })
        await target.withAccount(accountId, unit)
        throw new Error("commit outcome unknown")
      }
    },
  })
}

/**
 * A store seen WITHOUT the optional multi-account commit (amendment A-ATOMIC),
 * so the two-commit path of a transfer stays exercised even over a store that
 * implements it.
 */
export function noAcross(inner: StoragePort): StoragePort {
  return new Proxy(inner, {
    get(target, prop, recv) {
      if (prop === "commitAcross") return undefined
      const v = Reflect.get(target, prop, recv)
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v
    },
  })
}

/**
 * JSON of a value with object keys sorted at every depth: two records that differ only in key order (a
 * JSONB round-trip reorders keys) compare equal. Arrays keep their order.
 */
export function canonicalJson(v: unknown): string {
  const canon = (x: unknown): unknown =>
    Array.isArray(x)
      ? x.map(canon)
      : x !== null && typeof x === "object"
        ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([p], [q]) => (p < q ? -1 : p > q ? 1 : 0)).map(([k, w]) => [k, canon(w)]))
        : x
  return JSON.stringify(canon(v))
}
