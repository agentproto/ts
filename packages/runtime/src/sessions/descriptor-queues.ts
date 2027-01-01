/**
 * The messaging half of `SessionDescriptor`: the inbox of typed inter-session
 * messages, and the two prompt-queue bookkeeping fields. Split out of
 * `descriptor.ts` (a frozen file) and extended back into the descriptor, so
 * the shape reaching every reader is unchanged.
 */
import type { SessionMessage } from "../messaging/session-message.js"
import type { QueuedPrompt } from "./types.js"

export interface InboxQueueFields {
  /** Durable, bounded inbox of typed messages NOT yet consumed (AIP-46
   *  §Session messages): every accepted message lands here until it's
   *  delivered into a turn (auto-acked), returned by `inbox_wait` with
   *  `ack`, or acked via `inbox_ack`. `fyi` messages only ever live here
   *  (surfaced as a digest). Capped at `INBOX_CAP`, oldest dropped first
   *  (`[inbox] dropped`). Full history lives in the transcript, not here.
   *  New array on every mutation, like `promptQueue`. */
  inbox?: SessionMessage[]
  /** FIFO of prompts that arrived while this session was mid-turn and
   *  requested queuing or arrived during compaction. Stale operator and
   *  parent instructions move ahead of child wakes. Index 0 is next to
   *  dispatch. A plain queued item is appended to the back; a
   *  `force`-queued one is inserted at the front, jumping everything
   *  already waiting WITHOUT cancelling the live turn (that's `interrupt`).
   *  Drained in this order by `dispatchQueuedPrompt` at the end of every
   *  `runAgentTurn`, never by the queued caller: a same-source run of plain
   *  prompts is ONE turn (`planDrainBatch`), an envelope with its run. Always
   *  replaced with a NEW array reference on every mutation (push, drain,
   *  removal), never mutated in place — the VS Code webview's
   *  `sessionDescriptorsEqual` diff is a shallow `!==` per field, so an
   *  in-place `.shift()` here would silently stop propagating queue
   *  changes to the transcript panel. `[]` (not absent) once anything
   *  has ever been queued. */
  promptQueue?: QueuedPrompt[]
  /** Bounded window of ACCEPTED `enqueuePrompt` `dedupeKey`s, newest last
   *  (`{ key, at }`, ISO `at`), so a retried prompt (an MCP client that
   *  timed out and calls again, or a replayed durable reaction) is delivered
   *  at most once inside `PROMPT_DEDUPE_TTL_MS` (24 hours). Recording first
   *  drops entries older than the TTL, then appends, then evicts the oldest
   *  while the length exceeds `PROMPT_DEDUPE_MAX` (128); a lookup ignores an
   *  entry older than the TTL. Always replaced with a NEW array on every
   *  change, like `promptQueue`, and persisted with the descriptor through
   *  `schedulePersist()`. Removing a waiting item with
   *  `removeQueuedPrompt` does NOT free its key: dropping is an explicit
   *  cancel, and a retry must not resurrect it. Residual: a daemon crash
   *  between recording an idle session's key and its turn actually starting
   *  loses that prompt (same as today without a key); a queued item is
   *  persisted with its key in one step, so it is not lost. */
  promptDedupe?: Array<{ key: string; at: string }>
}
