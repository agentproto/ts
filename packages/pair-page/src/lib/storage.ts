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
