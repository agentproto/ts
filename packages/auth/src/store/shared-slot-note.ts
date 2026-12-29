import { KeychainStore } from "./keychain-store.js"
import type { CredentialStore, StoreRef } from "./types.js"

/**
 * The sentence to add to a "no value stored" error when the value exists in the
 * shared (default-home) slot but not in this home's own: a secret saved before
 * homes had slots of their own. Existence only — the value is never read.
 * Empty when there is nothing to say (default home, or no such entry).
 */
export async function sharedSlotNote(
  ref: StoreRef,
  fix: string,
  store: Pick<CredentialStore, "heldOnlyInSharedSlot"> = new KeychainStore(),
): Promise<string> {
  try {
    if (!(await store.heldOnlyInSharedSlot?.(ref))) return ""
  } catch {
    return ""
  }
  return (
    ` An entry with this name still exists in the shared key store slot of the default home. ` +
    `This home no longer reads it, so ${fix}`
  )
}
