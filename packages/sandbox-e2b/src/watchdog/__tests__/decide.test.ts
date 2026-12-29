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

  it("a paused box counts as bad", () => {
    const paused: Probe = { at: 0, control: "ok", state: "paused" }
    expect(run([paused, paused, paused]).last.actions).toContainEqual({ type: "restart" })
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
    expect(later.actions).toEqual([{ type: "restart" }])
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
})
