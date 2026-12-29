import { describe, expect, it } from "vitest"
import { decide } from "../decide.js"
import { DEFAULT_WATCH_CONFIG, EMPTY_STATE, type Probe, type WatchState } from "../types.js"

const cfg = DEFAULT_WATCH_CONFIG
const bad: Probe = { at: 0, control: "ok", state: "running", health: false }
const good: Probe = { at: 0, control: "ok", state: "running", health: true }
const fresh = (): WatchState => ({ ...EMPTY_STATE, outbox: [] })

/** Feed a sequence of probes one minute apart; returns the decision of the last one. */
function run(probes: Array<Probe | { gapMs: number } | { hold: Probe }>, start: WatchState = fresh()) {
  let state = start
  let now = 1_000_000
  let last = decide({ probe: good, state, hold: false, now, cfg })
  const all = [] as typeof last[]
  for (const p of probes) {
    if ("gapMs" in p) {
      now += p.gapMs
      continue
    }
    now += cfg.intervalMs
    const hold = "hold" in p
    const probe = "hold" in p ? p.hold : p
    last = decide({ probe, state, hold, now, cfg })
    state = last.state
    all.push(last)
  }
  return { last, all }
}

describe("decide", () => {
  it("two bad measurements do nothing; the third declares down and asks for ONE restart", () => {
    const { all } = run([bad, bad, bad])
    expect(all[0]!.actions).toEqual([])
    expect(all[1]!.actions).toEqual([])
    expect(all[2]!.actions).toEqual([{ type: "notice", kind: "down" }, { type: "restart" }])
    expect(all[2]!.state.status).toBe("down")
  })

  it("down is dated at the first bad measurement, not at the third", () => {
    const { all } = run([bad, bad, bad])
    const first = all[0]!.state.lastTickAt!
    expect(all[2]!.state.downSince).toBe(first)
  })

  it("a good measurement resets the streak", () => {
    const { last } = run([bad, bad, good, bad, bad])
    expect(last.actions).toEqual([])
    expect(last.state.badStreak).toBe(2)
  })

  const paused: Probe = { at: 0, control: "ok", state: "paused", reason: "paused" }

  it("a healthy box that is then paused is idle: no streak, no alert, no restart, however long it sleeps", () => {
    const { all, last } = run([good, ...Array.from({ length: 40 }, () => paused)])
    expect(all.slice(1).every(d => d.reason === "idle" && d.actions.length === 0)).toBe(true)
    expect(last.state.status).toBe("up")
    expect(last.state.badStreak).toBe(0)
  })

  it("the wake-up of an idle box is measured like any other: healthy again = nothing to say", () => {
    const { last } = run([good, paused, paused, paused, paused, good])
    expect(last.reason).toBe("good")
    expect(last.actions).toEqual([])
  })

  it("a REAL failure after the wake-up is still seen: three bad measurements declare it down and restart it", () => {
    const { all } = run([good, paused, paused, paused, bad, bad, bad])
    expect(all[3]!.actions).toEqual([])
    expect(all[6]!.actions).toEqual([{ type: "notice", kind: "down" }, { type: "restart" }])
  })

  it("a box that was already failing and then got paused is still failing (a frozen box the provider paused)", () => {
    const { all } = run([bad, bad, paused])
    expect(all[2]!.reason).toBe("bad")
    expect(all[2]!.actions).toEqual([{ type: "notice", kind: "down" }, { type: "restart" }])
  })

  it("a box declared down and now paused is restarted by a cold resume (no pause needed)", () => {
    const { last } = run([bad, bad, bad, paused], run([bad, bad, bad]).last.state)
    expect(last.state.status).toBe("down")
    expect(last.reason).toBe("bad")
  })

  it("healthy measurements remember when the box was last good and its newest write", () => {
    const { last } = run([{ ...good, lastWriteAt: 1_234_000 }])
    expect(last.state.lastGoodAt).toBe(last.state.lastTickAt)
    expect(last.state.lastWriteAt).toBe(1_234_000)
  })

  it("a hold (deliberate pause, restore, activation) triggers nothing and clears the streak", () => {
    const { last, all } = run([bad, bad, { hold: bad }, bad, bad])
    expect(all[2]!.reason).toBe("hold")
    expect(last.actions).toEqual([])
    expect(last.state.badStreak).toBe(2)
    const inBox = run([bad, bad, { ...bad, boxHold: true }]).last
    expect(inBox.actions).toEqual([])
    expect(inBox.state.badStreak).toBe(0)
  })

  it("a long gap between ticks (this host slept) discards the streak instead of counting a failure", () => {
    const { last } = run([bad, bad, { gapMs: 30 * 60_000 }, bad])
    expect(last.reason).toBe("host-slept")
    expect(last.state.badStreak).toBe(1)
    expect(last.actions).toEqual([])
  })

  it("an unreachable control plane (no network) is inconclusive: never a failure, never a reset", () => {
    const off: Probe = { at: 0, control: "unreachable" }
    const { all, last } = run([off, off, off, off, off])
    expect(all.every(d => d.actions.length === 0)).toBe(true)
    expect(last.state.status).toBe("up")
    const mixed = run([bad, bad, off, bad])
    expect(mixed.last.actions).toContainEqual({ type: "restart" }) // the box really failed three times
  })

  it("at most one restart per cooldown window, and a down inside the window triggers no restart", () => {
    const first = run([bad, bad, bad]).last.state
    const next = decide({ probe: bad, state: first, hold: false, now: first.lastTickAt! + 60_000, cfg })
    expect(next.actions).toEqual([{ type: "restart" }]) // lastRestartAt not set by decide: the loop sets it
    const withRestart: WatchState = { ...first, lastRestartAt: first.lastTickAt }
    const blocked = decide({ probe: bad, state: withRestart, hold: false, now: first.lastTickAt! + 60_000, cfg })
    expect(blocked.actions).toEqual([])
    const later = decide({ probe: bad, state: { ...withRestart, lastTickAt: first.lastTickAt! + cfg.cooldownMs - 30_000 }, hold: false, now: first.lastTickAt! + cfg.cooldownMs + 1, cfg })
    expect(later.actions).toContainEqual({ type: "restart" })
  })

  it("a restart that changed nothing is retried when its short delay is over, not after the whole cooldown", () => {
    const first = run([bad, bad, bad]).last.state
    const waiting: WatchState = { ...first, lastRestartAt: undefined, retryNotBefore: first.lastTickAt! + 120_000 }
    expect(decide({ probe: bad, state: waiting, hold: false, now: first.lastTickAt! + 60_000, cfg }).actions).toEqual([])
    expect(decide({ probe: bad, state: waiting, hold: false, now: first.lastTickAt! + 120_000, cfg }).actions).toEqual([{ type: "restart" }])
  })

  it("a box still down after the still-down delay gets exactly one more notice", () => {
    const first = run([bad, bad, bad]).last.state
    const at = first.downDeclaredAt! + cfg.stillDownAfterMs
    const one = decide({ probe: bad, state: { ...first, lastRestartAt: first.lastTickAt, lastTickAt: at - 60_000 }, hold: false, now: at, cfg })
    expect(one.actions).toContainEqual({ type: "notice", kind: "still-down" })
    const two = decide({ probe: bad, state: one.state, hold: false, now: at + 60_000, cfg })
    expect(two.actions).not.toContainEqual({ type: "notice", kind: "still-down" })
  })

  it("a missing box is announced once and never restarted", () => {
    const gone: Probe = { at: 0, control: "ok", state: "missing" }
    const { all } = run([gone, gone, gone])
    expect(all[0]!.actions).toEqual([{ type: "notice", kind: "missing" }])
    expect(all[1]!.actions).toEqual([])
    expect(all[2]!.actions.some(a => a.type === "restart")).toBe(false)
  })

  it("a missing box that reappears unhealthy is announced down BEFORE its restart", () => {
    const gone: Probe = { at: 0, control: "ok", state: "missing" }
    const { all } = run([gone, bad, bad, bad])
    expect(all[3]!.actions).toEqual([{ type: "notice", kind: "down" }, { type: "restart" }])
  })

  it("a missing box that reappears healthy is confirmed back", () => {
    const gone: Probe = { at: 0, control: "ok", state: "missing" }
    expect(run([gone, good]).last.actions).toEqual([{ type: "confirm-back" }])
  })

  it("a box that recovers by itself while marked down asks for a confirmation, not silence", () => {
    const { last } = run([bad, bad, bad, good])
    expect(last.actions).toEqual([{ type: "confirm-back" }])
  })

  it("going missing or starting a new outage clears the previous outage's retry state", () => {
    const stale: WatchState = { ...fresh(), status: "down", downSince: 1, stillDownNotified: true, retryNotBefore: 9e12, untouchedFailures: 7, lastTickAt: 1_000_000 }
    const gone = decide({ probe: { at: 0, control: "ok", state: "missing" }, state: stale, hold: false, now: 1_060_000, cfg })
    expect(gone.state).toMatchObject({ status: "missing" })
    expect(gone.state.stillDownNotified).toBeUndefined()
    expect(gone.state.retryNotBefore).toBeUndefined()
    expect(gone.state.untouchedFailures).toBeUndefined()
  })

  it("with a large interval, the still-down delay counts from the declaration, not from the first bad measurement", () => {
    const big = { ...cfg, intervalMs: 20 * 60_000, sleepGapMs: 60 * 60_000 }
    const t0 = 10_000_000
    // First bad measurement 40 minutes before the third one: the outage is DATED 40 minutes back but declared only now.
    let state: WatchState = { ...fresh(), lastTickAt: t0 - 20 * 60_000 }
    const ticks: ReturnType<typeof decide>[] = []
    for (const at of [t0 - 40 * 60_000, t0 - 20 * 60_000, t0]) {
      const d = decide({ probe: bad, state: { ...state, lastTickAt: at - 20 * 60_000 }, hold: false, now: at, cfg: big })
      state = d.state
      ticks.push(d)
    }
    expect(ticks[2]!.actions).toContainEqual({ type: "notice", kind: "down" })
    expect(ticks[2]!.actions).not.toContainEqual({ type: "notice", kind: "still-down" })
    expect(state.downSince).toBe(t0 - 40 * 60_000)
    expect(state.downDeclaredAt).toBe(t0)
    const early = decide({ probe: bad, state: { ...state, lastRestartAt: t0, lastTickAt: t0 + 4 * 60_000 }, hold: false, now: t0 + 14 * 60_000, cfg: big })
    expect(early.actions).not.toContainEqual({ type: "notice", kind: "still-down" })
    const due = decide({ probe: bad, state: { ...state, lastRestartAt: t0, lastTickAt: t0 + 5 * 60_000 }, hold: false, now: t0 + 15 * 60_000, cfg: big })
    expect(due.actions).toContainEqual({ type: "notice", kind: "still-down" })
  })
})
