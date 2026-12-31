/**
 * One nudge round of a completion policy: prompt the members of the watched
 * group and report which ones finished their turn meanwhile.
 *
 * `SessionsRegistry.sendPrompt` resolves only after the prompted turn is over,
 * so the nudged turn's `session:turn-end` is emitted BEFORE it resolves. The
 * policy is still `nudging` then and its own subscriptions ignore the event;
 * without this collection the policy would wait for a turn-end already gone.
 */

import type { SessionEventBus } from "../sessions/event-bus.js"
import type { SessionsRegistry } from "../sessions/contract.js"

/** Rejects when a nudge cannot be delivered. */
export async function runNudgeRound(opts: {
  registry: Pick<SessionsRegistry, "sendPrompt">
  sessionEvents: SessionEventBus
  /** Sessions to prompt, one after the other. */
  sessionIds: readonly string[]
  message: string
}): Promise<Set<string>> {
  const done = new Set<string>()
  const onDone = (ev: { sessionId: string }) => {
    done.add(ev.sessionId)
  }
  const unsubscribes = [
    opts.sessionEvents.on("session:turn-end", onDone),
    opts.sessionEvents.on("session:exited", onDone),
  ]
  try {
    for (const id of opts.sessionIds) {
      done.delete(id) // a turn that ended before this nudge is not the nudged one
      await opts.registry.sendPrompt(id, opts.message, { source: "daemon:nudge" })
    }
  } finally {
    for (const unsubscribe of unsubscribes) unsubscribe()
  }
  return done
}
