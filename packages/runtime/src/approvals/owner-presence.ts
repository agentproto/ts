/**
 * "A person is present": the in-memory object the approvals engine produces when the verified owner
 * really approved a personal request. It is what an effect that needs the owner in person takes as an
 * argument: never a boolean or a string, and never read from an argument, a header, the environment,
 * a command line or a file.
 *
 * Only the engine can make one: it claims the issuer once, when its module loads, and a second claim
 * throws. An instance is known by identity, so a copy, a parsed JSON value or a clone is not one, and it
 * refuses to be serialised: it never crosses a process boundary and does not survive a restart.
 */

const issued = new WeakSet<object>()

class OwnerPresenceImpl {
  /** Private field: no object literal or JSON value has this type. */
  readonly #requestId: string

  constructor(
    requestId: string,
    /** The payload the owner approved (`ApprovalRecord.payloadHash`). */
    readonly payloadHash: string,
    readonly decidedAt: string,
    /** The deadline of the request: a consumer refuses a presence past it. */
    readonly expiresAt: string | undefined,
  ) {
    this.#requestId = requestId
    issued.add(this)
    Object.freeze(this)
  }

  get requestId(): string {
    return this.#requestId
  }

  toJSON(): never {
    throw new Error("an owner presence is not serialisable")
  }
}

export type OwnerPresence = OwnerPresenceImpl

export const isOwnerPresence = (value: unknown): value is OwnerPresence => typeof value === "object" && value !== null && issued.has(value)

export type OwnerPresenceIssuer = (approved: { id: string; payloadHash: string; decidedAt: string; expiresAt?: string | undefined }) => OwnerPresence

let claimed = false

/** For `engine.ts` alone. */
export function claimOwnerPresenceIssuer(): OwnerPresenceIssuer {
  if (claimed) throw new Error("the owner presence issuer belongs to the approvals engine")
  claimed = true
  return a => new OwnerPresenceImpl(a.id, a.payloadHash, a.decidedAt, a.expiresAt)
}
