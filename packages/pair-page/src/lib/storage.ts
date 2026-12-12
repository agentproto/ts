/**
 * Storage durability: asking the browser to keep this origin's data, reading
 * back what was written, and describing the state for the "not paired" screen.
 */

import type { CredentialStore, PairCredential } from "@agentproto/pairing"

export class CredentialNotKeptError extends Error {
  readonly code = "credential_not_kept"
}

interface StorageManagerLike {
  persist?: () => Promise<boolean>
  persisted?: () => Promise<boolean>
}

/** `navigator.storage.persist()`: true granted, false refused, null unavailable or threw. */
export async function requestPersistence(storage: StorageManagerLike | undefined): Promise<boolean | null> {
  if (!storage?.persist) return null
  try {
    return await storage.persist()
  } catch {
    return null
  }
}

export type PersistenceState = "persistent" | "best-effort" | "unknown"

/**
 * Ask the browser to keep this origin's data, and report where that leaves
 * us. Safe to call on every page open: an already-persistent origin is
 * reported without a new request, and a refused request costs nothing.
 * `best-effort` means the browser may erase the pairing (storage pressure,
 * days without use); `unknown` means the browser cannot say.
 */
export async function ensurePersistence(storage: StorageManagerLike | undefined): Promise<PersistenceState> {
  if (!storage?.persisted && !storage?.persist) return "unknown"
  try {
    if (storage.persisted && (await storage.persisted())) return "persistent"
  } catch {
    // fall through to asking
  }
  const granted = await requestPersistence(storage)
  if (granted === true) return "persistent"
  if (granted === false) return "best-effort"
  // persist() missing or threw: trust persisted() if it can answer at all.
  return storage.persisted ? "best-effort" : "unknown"
}

/** Shown while the browser has not promised to keep the pairing. */
export const STORAGE_WARNING =
  "This browser may erase the pairing. Add this page to the home screen (browser menu, \"Add to Home screen\" or \"Install app\") and open it from there, so the pairing is kept."

/** `navigator.storage.persisted()`, as a one-line diagnostic. */
export async function describePersistence(storage: StorageManagerLike | undefined): Promise<string> {
  if (!storage?.persisted) return "storage persistence: unsupported"
  try {
    return `storage persisted: ${(await storage.persisted()) ? "yes" : "no"}`
  } catch {
    return "storage persistence: unknown"
  }
}

/**
 * Write `credential`, then read it back. A store that accepts the write but
 * does not hand it back (a webview that drops site data) must not be reported
 * as paired.
 */
export async function putVerified(store: CredentialStore, credential: PairCredential): Promise<void> {
  await store.put(credential)
  let back: PairCredential | undefined
  try {
    back = await store.get(credential.id)
  } catch (err) {
    throw new CredentialNotKeptError(
      `the pairing was confirmed but this browser could not read it back (${err instanceof Error ? err.message : String(err)}); remove the half-made pairing on the computer with \`agentproto pair revoke\``,
    )
  }
  if (!back || back.id !== credential.id || back.fingerprint !== credential.fingerprint) {
    throw new CredentialNotKeptError("the pairing was confirmed but this browser did not keep it (storage is not persistent here); remove the half-made pairing on the computer with `agentproto pair revoke`")
  }
}
