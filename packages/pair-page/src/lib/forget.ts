/**
 * Forget one daemon's pairing on this browser: the stored credential, its
 * recovery record and its service worker, without touching any other daemon's
 * pairing on the same origin.
 */

import type { CredentialStore, RecoveryStore } from "@agentproto/pairing"

export interface ForgetPairingDeps {
  store: Pick<CredentialStore, "delete">
  recovery: Pick<RecoveryStore, "delete">
  unregister?: (id: string) => Promise<void>
}

export async function forgetStoredPairing(id: string, deps: ForgetPairingDeps): Promise<void> {
  await deps.store.delete(id)
  // An explicit forget must not be undone by the recovery path.
  await deps.recovery.delete(id).catch(() => {})
  await deps.unregister?.(id)
}
