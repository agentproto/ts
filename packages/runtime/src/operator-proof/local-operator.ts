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

const MINTED = new WeakSet<object>()

export function mintLocalOperatorProof(): LocalOperatorProof {
  const proof = Object.freeze({}) as LocalOperatorProof
  MINTED.add(proof)
  return proof
}

/** True only for a value `mintLocalOperatorProof` returned: not a copy, not a look-alike. */
export function isLocalOperatorProof(value: unknown): value is LocalOperatorProof {
  return typeof value === "object" && value !== null && MINTED.has(value)
}
