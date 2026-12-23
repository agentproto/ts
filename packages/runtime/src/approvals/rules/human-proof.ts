/**
 * The witness of a proven human.
 *
 * Sealing the rules (`seal.ts`) takes a {@link HumanProof}. Only the approvals
 * engine, from the decision of a human channel it verified itself, may build
 * one; this module is deliberately NOT re-exported by `index.ts`, and a value
 * that was not minted here (a JSON object a tool received, a lookalike) is
 * refused by {@link isHumanProof}. Which channels count as proof is decided
 * where the proof is minted, not here.
 */

declare const humanProofBrand: unique symbol

export interface HumanProof {
  readonly [humanProofBrand]: true
  /** The human channel that carried the decision. */
  readonly channel: string
  /** The attested actor of that channel. */
  readonly actor: string
  /** ISO time of the decision. */
  readonly decidedAt: string
}

const minted = new WeakSet<object>()

/** Build the witness. Engine code only. */
export function createHumanProof(input: { channel: string; actor: string; decidedAt: string }): HumanProof {
  const proof = Object.freeze({ ...input }) as unknown as HumanProof
  minted.add(proof)
  return proof
}

export function isHumanProof(value: unknown): value is HumanProof {
  return typeof value === "object" && value !== null && minted.has(value)
}
