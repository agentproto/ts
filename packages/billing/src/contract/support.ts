/**
 * Store wrappers the contract cases use to simulate a store whose write can
 * lose its acknowledgement: the write lands (or not), then the call throws.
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
