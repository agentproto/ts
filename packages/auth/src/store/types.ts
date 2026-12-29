/**
 * CredentialStore — pluggable backend for persisting AIP-50 credentials.
 *
 * Flow engines read/write through this interface instead of hard-coding a
 * specific backend. `StoreRef.path` is the storage slot key — the macOS
 * Keychain "service" name today, a Map key for `MemoryStore`, a JSON object
 * key for `FileStore`.
 */

/** A persisted credential value plus the bookkeeping needed to use it again
 *  without re-running the auth flow. */
export interface StoredCredential {
  /** The raw credential string — a PAT, an identity assertion JWT, … */
  value: string
  /** What `value` is. Mirrors `FlowResult.tokenKind`. */
  kind: "pat" | "assertion" | "oat" | "daemon"
  /** ISO 8601 expiry, when the credential has one. */
  expiresAt?: string
  /** Backend- or flow-specific extras that don't fit `value`/`kind`/`expiresAt`. */
  metadata?: Record<string, unknown>
}

/** Where a credential lives, independent of backend. */
export interface StoreRef {
  /** Storage slot key — a Keychain service name, a file-store map key, … */
  path: string
  /** Sub-slot within `path` (a Keychain account, …). Defaults to `path`
   *  itself when a backend needs *some* account and none was resolved. */
  account?: string
  /** A profile's recorded slot: in a home other than the default one, a read
   *  also tries the shared slot when the home's own is empty. Writes and
   *  deletes ignore it. See `profileSlot`. */
  sharedFallback?: boolean
}

/** A pluggable credential backend. Flow engines depend on this interface,
 *  never on a concrete backend — see `KeychainStore`, `MemoryStore`, `FileStore`. */
export interface CredentialStore {
  /** Read the credential at `ref`, or `undefined` if none is stored. */
  read(ref: StoreRef): Promise<StoredCredential | undefined>
  /** Whether a credential is stored at `ref`, without reading it. Throws when
   *  the backend cannot tell, where `read` may answer `undefined`. */
  has?(ref: StoreRef): Promise<boolean>
  /** Whether this home has no entry at `ref` but the shared (default-home) slot
   *  holds one. Existence only, never the value. Absent ⇒ the backend has no
   *  shared slot. */
  heldOnlyInSharedSlot?(ref: StoreRef): Promise<boolean>
  /** Write (or overwrite) the credential at `ref`. */
  write(ref: StoreRef, cred: StoredCredential): Promise<void>
  /** Remove the credential at `ref`, if the backend supports deletion. */
  delete?(ref: StoreRef): Promise<void>
}

/** The ref to read a profile's recorded `credentialRef` with. In a home other
 *  than the default one, a profile may record a slot the shared store holds
 *  under its bare name; this lets the read find it. */
export function profileSlot(credentialRef: string): StoreRef {
  return { path: credentialRef, sharedFallback: true }
}
