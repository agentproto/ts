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

const storage = new AsyncLocalStorage<ProofHandle>()

/** The proof of the request this code runs under; undefined outside an HTTP request. */
export function currentCallerProof(): CallerProof | undefined {
  return storage.getStore()?.current()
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

const exits: Array<<T>(fn: () => T) => T> = []
/** Other per-request contexts that leave at the same place as the proof (the request's reach, `apps/isolated/reach.ts`). */
export function alsoOutsideProof(exit: <T>(fn: () => T) => T): void { exits.push(exit) }
