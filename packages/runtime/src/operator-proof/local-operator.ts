import type { ProvedIdentity } from "../access/identity.js"

/**
 * A value saying "this request comes from the operator at this machine's
 * console", for code that must not take a plain boolean for it.
 *
 * Only the operator-proof check may call `mintLocalOperatorProof`, after it has
 * accepted the proof of the request being handled. Mint one per request and
 * never keep it. Nothing calls it yet.
 */

declare const BRAND: unique symbol
export type LocalOperatorProof = Readonly<{ [BRAND]: true }>

const MINTED = new WeakMap<object, Readonly<ProvedIdentity>>()

export function mintLocalOperatorProof(identity: ProvedIdentity): LocalOperatorProof {
  const proof = Object.freeze({}) as LocalOperatorProof
  MINTED.set(proof, Object.freeze({ ...identity }))
  return proof
}

/** True only for a value `mintLocalOperatorProof` returned: not a copy, not a look-alike. */
export function isLocalOperatorProof(value: unknown, identity: ProvedIdentity): value is LocalOperatorProof {
  const proved = typeof value === "object" && value !== null ? MINTED.get(value) : undefined
  return proved?.provider === identity.provider && proved.subject === identity.subject
}
