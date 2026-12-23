/**
 * Who the owner is, read from the configuration and nothing else. A daemon with exactly one declared
 * human has one owner: that human, recognised only when a channel brings an `actorId` its surface
 * verified (an approval link's verified user, a chat adapter's verified member) equal to the declared id.
 * No declared human, or several, gives no proof: a personal request is then refused at the opening,
 * rather than opened for anyone to answer. A channel with no verified actor (the daemon token alone) never proves the owner.
 *
 * The actor id reaches the engine only from those surfaces: `POST /approvals/:id/decision` (daemon token)
 * passes none, the link route takes it from the verified link, the adapter route from the adapter's own
 * `verifyActor`, never from the request body.
 */

import type { OwnerProof } from "./request-intake/owner.js"

export function ownerProofFromHumans(humanIds: readonly string[], channel: string): OwnerProof | undefined {
  const ids = [...new Set(humanIds)]
  const [only] = ids
  if (ids.length !== 1 || only === undefined) return undefined
  return {
    channels: [channel],
    isOwner: (decidedOn, actorId) => decidedOn === channel && actorId !== undefined && actorId === only,
  }
}
