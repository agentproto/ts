import type { Action, Decision, Probe, WatchConfig, WatchState } from "./types.js"

/**
 * Pure decision of one tick. Rules:
 *  - a hold (deliberate pause, restore, activation) never triggers anything and clears the streak;
 *  - a long gap since the previous tick means this host slept: the streak is discarded;
 *  - an unreachable control plane is inconclusive: neither counted nor reset;
 *  - a box that was healthy and is now paused is idle (the provider pauses idle boxes by design): no streak, no
 *    alert, no restart, and its wake-up is measured like any other. A box that was already failing and then
 *    got paused is still failing;
 *  - "down" needs `badLimit` consecutive bad measurements; one restart per cooldown window, except that a restart
 *    which changed nothing (see `retryNotBefore`) is retried after a short, doubling delay;
 *  - a box still down after `stillDownAfterMs` gets one more notice;
 *  - a missing box is announced, never "restarted".
 */
/** Forget everything that belongs to the previous outage. */
function resetOutage(state: WatchState): void {
  delete state.stillDownNotified
  delete state.downDeclaredAt
  delete state.retryNotBefore
  delete state.untouchedFailures
}

export function decide(input: {
  probe: Probe
  state: WatchState
  hold: boolean
  now: number
  cfg: WatchConfig
}): Decision {
  const { probe, hold, now, cfg } = input
  const state: WatchState = { ...input.state, outbox: input.state.outbox }
  const gap = state.lastTickAt === undefined ? 0 : now - state.lastTickAt
  state.lastTickAt = now

  if (hold || probe.boxHold) {
    state.badStreak = 0
    return { state, actions: [], reason: "hold" }
  }
  let slept = false
  if (gap > cfg.sleepGapMs) {
    state.badStreak = 0
    slept = true
  }
  if (probe.control === "unreachable") return { state, actions: [], reason: "inconclusive" }

  const actions: Action[] = []
  if (probe.state === "missing") {
    state.badStreak = 0
    if (state.status !== "missing") {
      state.status = "missing"
      resetOutage(state)
      actions.push({ type: "notice", kind: "missing" })
    }
    return { state, actions, reason: "missing" }
  }
  if (state.status === "missing") {
    // It reappeared. It is "up" again for the streak logic (so an unhealthy one is announced down before any restart),
    // and `wasMissing` makes its first healthy measurement a confirmed "back".
    state.status = "up"
    state.wasMissing = true
  }

  if (probe.state === "paused" && state.status === "up" && state.badStreak === 0) return { state, actions: [], reason: "idle" }

  const good = probe.state === "running" && probe.health === true
  if (good) {
    state.badStreak = 0
    state.lastGoodAt = now
    if (probe.lastWriteAt !== undefined) state.lastWriteAt = probe.lastWriteAt
    if (state.status === "down" || state.wasMissing) actions.push({ type: "confirm-back" })
    return { state, actions, reason: slept ? "host-slept" : "good" }
  }

  state.badStreak += 1
  if (state.badStreak === 1) state.firstBadAt = now
  if (state.badStreak < cfg.badLimit) return { state, actions, reason: slept ? "host-slept" : "bad" }
  if (state.status === "up") {
    state.status = "down"
    resetOutage(state) // a new outage starts with a clean retry backoff and its own still-down notice
    state.downDeclaredAt = now
    state.downSince = state.firstBadAt ?? now // report when it really stopped answering, not when we gave up waiting
    actions.push({ type: "notice", kind: "down" })
  }
  if (!state.stillDownNotified && now - (state.downDeclaredAt ?? now) >= cfg.stillDownAfterMs) {
    state.stillDownNotified = true
    actions.push({ type: "notice", kind: "still-down" })
  }
  const last = state.lastRestartAt
  const cooled = last === undefined || now - last >= cfg.cooldownMs
  const retryDue = state.retryNotBefore === undefined || now >= state.retryNotBefore
  if (cooled && retryDue) actions.push({ type: "restart" })
  return { state, actions, reason: "bad" }
}
