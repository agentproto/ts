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

class HumanProofImpl {
  /** Makes the type nominal: an object literal never fits it. */
  readonly #minted = true
  constructor(
    /** The human channel that carried the decision. */
    readonly channel: string,
    /** The attested actor of that channel. */
    readonly actor: string,
    /** ISO time of the decision. */
    readonly decidedAt: string,
  ) {
    Object.freeze(this)
  }
  static is(value: unknown): boolean {
    return typeof value === "object" && value !== null && #minted in value
  }
}

export type HumanProof = HumanProofImpl

/** Build the witness. Engine code only. */
export function createHumanProof(input: { channel: string; actor: string; decidedAt: string }): HumanProof {
  return new HumanProofImpl(input.channel, input.actor, input.decidedAt)
}

export function isHumanProof(value: unknown): value is HumanProof {
  return HumanProofImpl.is(value)
}
