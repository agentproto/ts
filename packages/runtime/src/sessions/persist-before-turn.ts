/**
 * Flush the registry's persisted state before an action that must not run on
 * top of a stale snapshot.
 *
 * Persist rounds coalesce: a request that arrives while a round is writing is
 * folded into that round's rerun and answers at once, so awaiting a plain
 * persist can resolve before the caller's change is on disk. This waits the
 * round out, then takes one that snapshots the current state.
 *
 * Used at a prompt's dequeue, before its turn starts: the prompt must be off
 * the persisted queue first, otherwise a hard kill leaves it looking like a
 * prompt that never ran, and the next boot would hand a possibly-executed turn
 * to the adapter a second time.
 */
export interface PersistFlush {
  /** True while a persist round is writing. */
  isPersisting(): boolean
  /** One persist round (coalesces into a running one). */
  persist(): Promise<void>
}

export async function persistBeforeTurn(flush: PersistFlush): Promise<void> {
  // Bounded: a write wedged on a stuck filesystem must not hold the turn forever.
  const deadline = Date.now() + 2_000
  while (flush.isPersisting() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 2))
  await flush.persist()
}
