/** What the host can prove about the owner, for a personal request and for reopening a refusal. */
export interface OwnerProof {
  /** The decision channels on which the owner can be recognised. A personal request is opened and announced on these only. */
  channels: readonly string[]
  /** This channel brought an actor id the surface verified, and it is the owner's. A channel with no verified actor is never the owner. */
  isOwner: (channel: string, actorId: string | undefined) => boolean
}
