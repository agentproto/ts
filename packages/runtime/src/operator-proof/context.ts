/** The caller proof of the request being served, carried to the code that runs under it. */

import { AsyncLocalStorage } from "node:async_hooks"

import type { CallerProof } from "./caller.js"
import type { ClientKind } from "./client-kind.js"

/** Evaluates lazily: a proof is bound to the request body, which is complete only once it was read. */
export interface ProofHandle {
  current(): CallerProof
  /** Declared by the client's headers, for counts only. */
  client?: ClientKind
}

// What runs under a context may carry no proof at all (`fireByHand`), so a stored handle may answer undefined.
const storage = new AsyncLocalStorage<Omit<ProofHandle, "current"> & { current(): CallerProof | undefined }>()

/** The proof of the request this code runs under; undefined outside an HTTP request. */
export function currentCallerProof(): CallerProof | undefined {
  return storage.getStore()?.current()
}

/** Identity of the proof context this code runs under: a new one wherever the proof is replaced or left. */
export function currentProofHandle(): object | undefined {
  return storage.getStore()
}

/** The same proof under a new handle: what was tied to the request itself (the owner-link mark) does not follow. */
export function underNewProofHandle<T>(fn: () => T): T {
  const held = storage.getStore()
  return held === undefined ? fn() : storage.run({ ...held }, fn)
}

/** The declared client kind of the request this code runs under, for counts. */
export function currentClientKind(): ClientKind | undefined {
  return storage.getStore()?.client
}

/** Run `fn` with `handle` as the proof of everything it goes on to do: scoped to `fn`, never set on a shared execution context. */
export function runWithProof<T>(handle: ProofHandle, fn: () => T): T {
  return storage.run(handle, fn)
}

/** Run `fn` with no proof of any request: for what is built once and outlives the request that asked for it. */
export function outsideProof<T>(fn: () => T): T {
  return exits.reduce<() => T>((inner, exit) => () => exit(inner), () => storage.exit(fn))()
}

/**
 * The proofs that answer for their caller, so a job does not take them. Any other kind, a future one included, is kept.
 * `app` is here because a gate allows it, as it does a session, where the job alone would be refused.
 */
const LEFT_AT_A_HAND_FIRE: ReadonlySet<CallerProof["kind"]> = new Set(["operator", "paired", "session", "scope", "app"])

/**
 * Start a job from a request (fired by hand, or by an event the request emitted): it has its own rights, not the caller's. A proof of {@link LEFT_AT_A_HAND_FIRE} does not go
 * into the run, which then reads no proof, as on the automatic tick. Any other one stays, because a gate reads no proof as the
 * daemon's own call and may allow it where that caller is refused. Judged lazily: a proof is complete once the body was read.
 * Only the proof changes: run launchers and the request's reach stay, so a routine of an isolated app is fired by hand from that app only.
 */
export function fireByHand<T>(fn: () => T): T {
  const held = storage.getStore()
  if (held === undefined) return fn()
  const current = (): CallerProof | undefined => {
    const proof = held.current()
    return proof === undefined || LEFT_AT_A_HAND_FIRE.has(proof.kind) ? undefined : proof
  }
  return storage.run({ ...held, current }, fn)
}

const exits: Array<<T>(fn: () => T) => T> = []
/** Other per-request contexts that leave at the same place as the proof (the request's reach, `apps/isolated/reach.ts`). */
export function alsoOutsideProof(exit: <T>(fn: () => T) => T): void { exits.push(exit) }
