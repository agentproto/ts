/**
 * The spawn-claim slot (#3648): who owns the "one session for one intent"
 * reservation, and whether the session behind a settled reservation is still
 * alive.
 *
 * One rule governs all of it: the read of the claim map and the install of a
 * placeholder happen in ONE synchronous section, with no `await` between
 * them. Every function here either obeys that or is the single liveness check
 * that runs while the slot is still occupied.
 */
import { evaluateSpawnAdmission, type SpawnAdmission, type SpawnAdmissionCheck } from "../../action-hooks/spawn-admission.js"
import type { SpawnAgentSessionResult } from "../session-spawn.js"
import { spawnAdmissionOutcome, type SpawnClaim } from "./spawn-helpers.js"

/** The registry surface the liveness check needs. */
type SessionLookup = { get(id: string): { status: string } | undefined }

/**
 * Is the session behind this settled claim still alive? A claim is a
 * validation ("one session for one intent"), not a lease on the session it
 * produced: by the time a retry arrives — up to the whole window later — that
 * session may have been killed, exited or reaped, and handing back its id
 * would send the caller to a corpse (#3648).
 *
 * This is the ONLY await on the claim path, and it runs only while the slot
 * still holds this very claim (see `claimSpawnIdempotency`).
 */
async function claimTargetIsLive(
  claim: SpawnClaim,
  registry: SessionLookup,
): Promise<boolean> {
  const result = await claim.result
  if (!result.ok) return false
  const status = (await registry.get(result.descriptor.id))?.status
  return status === "running" || status === "starting"
}

/** A claim this caller created: it owns the slot and must settle it. */
interface OwnedClaim {
  claim: SpawnClaim
  settle: (result: SpawnAgentSessionResult) => void
}

/**
 * Read the claim slot and, when it must OWN one, take it with an in-flight
 * placeholder — in ONE synchronous section, with no `await` between the read
 * and the write. That single rule is what collapses concurrent calls onto one
 * session: whoever reaches this function first installs the placeholder
 * before yielding, so the other caller finds it and joins its `result`
 * promise instead of spawning a second session.
 *
 * There is no "absent" outcome to reason about: either the caller owns the
 * slot it just wrote, or it joins the claim it found. `replace` is how a
 * caller that judged a DEAD claim swaps it in place — the dead entry is never
 * deleted into a gap that another caller could read as free.
 */
export function claimSlot(
  claims: Map<string, SpawnClaim>,
  key: string,
  windowMs: number | undefined,
  /** Replace exactly this entry (a dead claim this caller judged), never a
   *  different one a concurrent retry may have installed meanwhile. */
  replace?: SpawnClaim,
): { existing: SpawnClaim } | { owned: OwnedClaim } {
  const existing = claims.get(key)
  if (existing !== undefined && existing !== replace) return { existing }
  let resolve!: (result: SpawnAgentSessionResult) => void
  const claim: SpawnClaim = {
    result: new Promise(done => { resolve = done }),
    ...(windowMs !== undefined ? { windowMs } : {}),
  }
  claims.set(key, claim)
  const settle = (result: SpawnAgentSessionResult): void => {
    // Mutate THIS claim only: reading the key back could land on a successor
    // a later retry installed, stamping `resolvedAt` on the wrong entry.
    if (result.ok) claim.resolvedAt = Date.now()
    else if (claims.get(key) === claim) claims.delete(key)
    resolve(result)
  }
  return { owned: { claim, settle } }
}

/**
 * The slot held a SETTLED claim whose session may have died. Verify it
 * outside the synchronous section, then decide ownership again — still
 * synchronously — because a concurrent retry may have replaced the claim
 * while this check awaited: whoever finds the slot changed simply joins
 * what is there now, and only the caller that removes the dead claim
 * installs its replacement. No `undefined` is ever used to mean two things.
 */
export async function takeoverDeadClaim(
  claims: Map<string, SpawnClaim>,
  key: string,
  dead: SpawnClaim,
  windowMs: number | undefined,
  registry: SessionLookup,
): Promise<{ existing: SpawnClaim } | { owned: OwnedClaim }> {
  const live = await claimTargetIsLive(dead, registry)
  // From here to the return there is NO await: this is the synchronous
  // section that decides who owns the slot, and it must decide for both
  // concurrent retries at once.
  const current = claims.get(key)
  // A concurrent retry already replaced the dead claim: join theirs.
  if (current !== undefined && current !== dead) return { existing: current }
  if (live) {
    // Still alive. When the slot was evicted under us (a concurrent spawn's
    // `gcSpawnClaims` can drop an expired entry during this await), put it
    // back before answering: returning a claim nobody holds would let the
    // next caller install a fresh one and spawn a second session for the
    // same intent.
    if (current === undefined) claims.set(key, dead)
    return { existing: dead }
  }
  // Dead (or gone): swap in a fresh placeholder in ONE step. The dead entry
  // is never deleted into a gap another retry could read as "free", so
  // exactly one caller installs the replacement and the other joins it.
  return claimSlot(claims, key, windowMs, dead)
}

/**
 * Announce that this caller took a FRESH claim slot. Shared by the two ways
 * to reach one — an empty slot on the first read, and the slot freed by a
 * holder that just failed — so the action-hook counters see the same
 * `claim/allow` event on both.
 */
export function announceFreshClaim(
  notifySpawnAdmission: (check: SpawnAdmissionCheck, admission: SpawnAdmission) => void,
  claimSource: "explicit" | "implicit",
): void {
  const freshClaimCheck: SpawnAdmissionCheck = { stage: "claim", source: claimSource, existing: undefined }
  const freshClaimAdmission = evaluateSpawnAdmission(freshClaimCheck)
  notifySpawnAdmission(freshClaimCheck, freshClaimAdmission)
  if (spawnAdmissionOutcome(freshClaimAdmission) !== "allow") {
    throw new Error("unreachable spawn admission outcome")
  }
}
