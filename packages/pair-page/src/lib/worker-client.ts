/**
 * Page side of the pairing service worker: the origin's credential store,
 * worker registration, and page → worker messages.
 */

import {
  createIndexedDbCredentialStore,
  createIndexedDbPendingPairingStore,
  type CredentialStore,
  type PendingPairingStore,
  type RecoveryStore,
} from "@agentproto/pairing"
import { pageMode, scopeCredentialStore, type PageMode } from "./host"
import { forgetStoredPairing } from "./forget"
import { pageRecoveryStore } from "./recovery"
import { PAIR_SW_URL, pairingScope, type PairWorkerRequest } from "./pair"

let store: CredentialStore | null = null
let pending: PendingPairingStore | null = null

/** Which daemon this origin serves (see ./host). */
export function currentMode(): PageMode {
  return pageMode(window.location.hostname)
}

/** The origin's pairing credentials (IndexedDB, never localStorage), limited
 *  to this origin's daemon on a daemon origin. The worker opens the same
 *  database through the same scoping. */
export function pairStore(): CredentialStore {
  store ??= scopeCredentialStore(createIndexedDbCredentialStore(), currentMode())
  return store
}

/** The redundant copies (cookie + IndexedDB) of the recovery record that let
 *  this browser reattach to its daemon after it loses the credential. */
export function recoveryStore(): RecoveryStore {
  return pageRecoveryStore()
}

/** Pending pairings (a handshake that waits for the operator's confirmation),
 *  in their own IndexedDB database so they are never read as credentials. The
 *  caller applies the per-origin scope (see ./pending). */
export function pendingStore(): PendingPairingStore {
  pending ??= createIndexedDbPendingPairingStore()
  return pending
}

export function serviceWorkersSupported(): boolean {
  return typeof navigator !== "undefined" && "serviceWorker" in navigator
}

/** Register (or refresh) the worker for one pairing and resolve once it is
 *  active. `navigator.serviceWorker.ready` can't be used: it tracks the
 *  registration for *this* page's scope, and the pages that call this sit
 *  outside `/d/<id>/`. */
export async function registerPairingWorker(id: string): Promise<ServiceWorkerRegistration> {
  const reg = await navigator.serviceWorker.register(PAIR_SW_URL, { scope: pairingScope(id) })
  const worker = reg.installing ?? reg.waiting ?? reg.active
  if (worker && worker.state !== "activated") {
    await new Promise<void>((resolve, reject) => {
      const onChange = (): void => {
        if (worker.state === "activated") {
          worker.removeEventListener("statechange", onChange)
          resolve()
        } else if (worker.state === "redundant") {
          worker.removeEventListener("statechange", onChange)
          reject(new Error("the pairing service worker failed to install"))
        }
      }
      worker.addEventListener("statechange", onChange)
      onChange()
    })
  }
  return reg
}

export function postToWorker(reg: ServiceWorkerRegistration, message: PairWorkerRequest): boolean {
  const worker = reg.active
  if (!worker) return false
  worker.postMessage(message)
  return true
}

/** Forget a pairing on this device: drop the stored credential and the
 *  worker that served it. The daemon's record stays until `agentproto pair
 *  revoke`. */
export async function forgetPairing(id: string): Promise<void> {
  await forgetStoredPairing(id, {
    store: pairStore(),
    recovery: recoveryStore(),
    unregister: async fp => {
      if (!serviceWorkersSupported()) return
      const reg = await navigator.serviceWorker.getRegistration(pairingScope(fp))
      if (reg && new URL(reg.scope).pathname === pairingScope(fp)) {
        // Stop an active worker from retrying with the credential just deleted.
        postToWorker(reg, { type: "agentproto-pair:reset" })
        await reg.unregister()
      }
    },
  })
}
