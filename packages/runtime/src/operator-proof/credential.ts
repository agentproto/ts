/**
 * The daemon's side of the operator credential: it checks a presented value
 * against a hash it keeps in memory. The raw secret is read only to hash it
 * and is dropped at once; nothing here exposes it, and nothing is logged.
 *
 * The file is checked for change (inode, modification time, size) on each
 * check, so replacing it with `agentproto operator-credential rotate` takes
 * effect without a restart.
 */

import { createHash, timingSafeEqual } from "node:crypto"
import { statSync } from "node:fs"

import { ensureOperatorCredentialFile, operatorCredentialPath, readOperatorCredential } from "./client.js"

/** The longest value worth hashing; anything longer cannot be the secret. */
const MAX_PRESENTED_LENGTH = 512

export interface OperatorCredentialStore {
  /** Is `presented` the current secret? Constant-time comparison of hashes. */
  verify(presented: string): boolean
  /** Is a secret on file and readable? */
  configured(): boolean
}

const sha256 = (value: string): Buffer => createHash("sha256").update(value, "utf8").digest()

export function createOperatorCredentialStore(path: string = operatorCredentialPath()): OperatorCredentialStore {
  let hash: Buffer | undefined
  let signature: string | undefined
  const refresh = (): void => {
    let next: string | undefined
    try {
      const s = statSync(path)
      next = `${s.ino}:${s.mtimeMs}:${s.size}`
    } catch {
      hash = undefined
      signature = undefined
      return
    }
    if (next === signature) return
    const secret = readOperatorCredential(path)
    hash = secret === undefined ? undefined : sha256(secret)
    signature = next
  }
  return {
    verify(presented) {
      if (presented.length === 0 || presented.length > MAX_PRESENTED_LENGTH) return false
      refresh()
      return hash !== undefined && timingSafeEqual(sha256(presented), hash)
    },
    configured() {
      refresh()
      return hash !== undefined
    },
  }
}

let shared: { path: string; store: OperatorCredentialStore } | undefined

/** The daemon's store for the current home; creates the secret file when it is missing. */
export function sharedOperatorCredentialStore(): OperatorCredentialStore {
  const path = operatorCredentialPath()
  if (shared?.path !== path) {
    ensureOperatorCredentialFile(path)
    shared = { path, store: createOperatorCredentialStore(path) }
  }
  return shared.store
}

/** Boot step: make sure the secret file exists. Returns nothing a caller could log. */
export function ensureOperatorCredential(): void {
  sharedOperatorCredentialStore()
}
