/** The caller proof of the request being served, carried to the code that runs under it. */

import { AsyncLocalStorage } from "node:async_hooks"

import type { CallerProof } from "./caller.js"

/** Evaluates lazily: a proof is bound to the request body, which is complete only once it was read. */
export interface ProofHandle {
  current(): CallerProof
}

const storage = new AsyncLocalStorage<ProofHandle>()

/** Make `handle` the proof of everything this async execution goes on to do. */
export function enterProof(handle: ProofHandle): void {
  storage.enterWith(handle)
}

/** The proof of the request this code runs under; undefined outside an HTTP request. */
export function currentCallerProof(): CallerProof | undefined {
  return storage.getStore()?.current()
}

/** Run `fn` with `handle` as the proof (for code that is not under an HTTP request, e.g. tests). */
export function runWithProof<T>(handle: ProofHandle, fn: () => T): T {
  return storage.run(handle, fn)
}
