/**
 * The daemon's side of the operator credential. It keeps only the SHA-256 of
 * the secret in memory (the key the per-request proofs are signed with, see
 * `proof.ts`); the raw secret is read only to hash it and is dropped at once.
 * Nothing here exposes the secret, and nothing is logged.
 *
 * The file is checked for change (inode, modification time, size) on each
 * use, so `agentproto operator-credential rotate` takes effect without a
 * restart.
 */

import { statSync } from "node:fs"

import { ensureOperatorCredentialFile, operatorCredentialPath, readOperatorCredential } from "./client.js"
import { checkOperatorProof, keyOfSecret, type ProofBinding, type ProofCheck } from "./proof.js"

export interface OperatorCredentialStore {
  /** Is `proof` a valid, fresh proof of this exact request? */
  verifyProof(proof: string, binding: ProofBinding, nowMs?: number): boolean
  /** Same check, saying what the proof is: the operator's own tool, or a paired device's channel. */
  checkProof(proof: string, binding: ProofBinding, nowMs?: number): ProofCheck | undefined
  /** Is a valid secret on file? */
  configured(): boolean
}

export function createOperatorCredentialStore(path: string = operatorCredentialPath()): OperatorCredentialStore {
  let key: Buffer | undefined
  let signature: string | undefined
  const refresh = (): void => {
    let next: string
    try {
      const s = statSync(path)
      next = `${s.ino}:${s.mtimeMs}:${s.size}`
    } catch {
      key = undefined
      signature = undefined
      return
    }
    if (next === signature) return
    const secret = readOperatorCredential(path)
    key = secret === undefined ? undefined : keyOfSecret(secret)
    signature = next
  }
  return {
    verifyProof(proof, binding, nowMs) {
      return this.checkProof(proof, binding, nowMs)?.kind === "operator"
    },
    checkProof(proof, binding, nowMs) {
      if (proof.length === 0 || proof.length > 256) return undefined
      refresh()
      return key === undefined ? undefined : checkOperatorProof(key, proof, binding, nowMs)
    },
    configured() {
      refresh()
      return key !== undefined
    },
  }
}

let shared: { path: string; store: OperatorCredentialStore } | undefined

/** The daemon's store for the current home. Does not create the file. */
export function sharedOperatorCredentialStore(): OperatorCredentialStore {
  const path = operatorCredentialPath()
  if (shared?.path !== path) shared = { path, store: createOperatorCredentialStore(path) }
  return shared.store
}

/** Boot step of a real daemon: make sure a valid secret file exists. */
export function ensureOperatorCredential(): void {
  ensureOperatorCredentialFile()
}
