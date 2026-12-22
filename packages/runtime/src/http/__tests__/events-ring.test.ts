import { describe, expect, it, vi } from "vitest"
import { createRuntimeEvents, type RuntimeEvent } from "../../events.js"
import {
  EVENTS_RING_MAX_BYTES,
  EVENTS_RING_MAX_FRAMES,
  createEventsRing,
  eventsRingFor,
  formatEventsFrameId,
} from "../events-ring.js"

const AT = "2026-01-01T00:00:00.000Z"

function state(sessionId: string, busy = true): RuntimeEvent {
  return { type: "session.state", at: AT, sessionId, busy }
}

const remoteLog: RuntimeEvent = { type: "remote-log", at: AT, line: "noise" }

describe("events ring", () => {
  it("assigns a monotonic per-frame sequence and <epoch>-<seq> ids", () => {
    const ring = createEventsRing({ epoch: 1_700_000_000_000 })
    const a = ring.append(state("s1"))!
    const b = ring.append(state("s2"))!
    const c = ring.append(state("s3"))!

    expect([a.seq, b.seq, c.seq]).toEqual([1, 2, 3])
    expect([a.id, b.id, c.id]).toEqual([
      "1700000000000-1",
      "1700000000000-2",
      "1700000000000-3",
    ])
    expect(a.json).toBe(JSON.stringify(state("s1")))
    expect(ring.size).toBe(3)
    expect(ring.lastSeq).toBe(3)
  })

  it("uses now() as the epoch by default", () => {
    const ring = createEventsRing({ now: () => 42 })
    expect(ring.epoch).toBe(42)
    expect(ring.append(state("s1"))!.id).toBe("42-1")
  })

  it("does not store remote-log frames or give them an id", () => {
    const ring = createEventsRing({ epoch: 7 })
    const live: Array<{ event: RuntimeEvent; frame: unknown }> = []
    ring.subscribe(v => live.push(v))

    expect(ring.append(remoteLog)).toBeNull()
    expect(ring.size).toBe(0)
    expect(ring.lastSeq).toBe(0)
    expect(live).toHaveLength(1)
    expect(live[0]!.event).toEqual(remoteLog)
    expect(live[0]!.frame).toBeNull()

    const frame = ring.append(state("s1"))!
    expect(frame.seq).toBe(1)
    expect(frame.id).toBe("7-1")
    expect(ring.size).toBe(1)
  })

  it("since(id) returns the frames after it", () => {
    const ring = createEventsRing({ epoch: 10 })
    const a = ring.append(state("s1"))!
    const b = ring.append(state("s2"))!
    const c = ring.append(state("s3"))!

    const afterA = ring.since(a.id)
    expect("frames" in afterA && afterA.frames.map(f => f.seq)).toEqual([b.seq, c.seq])
    const afterC = ring.since(c.id)
    expect("frames" in afterC && afterC.frames).toEqual([])
  })

  it("since(id) returns gap markers for restart and eviction cases", () => {
    const ring = createEventsRing({ epoch: 10 })
    const a = ring.append(state("s1"))!
    ring.append(state("s2"))

    expect(ring.since("11-1")).toEqual({ gap: "restart" })
    expect(ring.since("nonsense")).toEqual({ gap: "restart" })
    expect(ring.since(formatEventsFrameId(10, 99))).toEqual({ gap: "restart" })

    const small = createEventsRing({ epoch: 20, maxFrames: 2 })
    small.append(state("s1"))
    small.append(state("s2"))
    small.append(state("s3"))
    expect(small.since(formatEventsFrameId(20, 1))).toEqual({ gap: "evicted" })
    expect(small.since(a.id)).toEqual({ gap: "restart" })
  })

  it(`keeps at most ${EVENTS_RING_MAX_FRAMES} frames, evicting the oldest`, () => {
    const ring = createEventsRing({ epoch: 1 })
    for (let i = 0; i < EVENTS_RING_MAX_FRAMES + 5; i++) {
      ring.append(state(`s${i}`))
    }
    expect(ring.size).toBe(EVENTS_RING_MAX_FRAMES)
    expect(ring.lastSeq).toBe(EVENTS_RING_MAX_FRAMES + 5)

    const oldest = ring.lastSeq - ring.size + 1
    expect(ring.since(`1-${oldest - 1}`)).toEqual({ gap: "evicted" })
    const resumed = ring.since(`1-${oldest}`)
    expect("frames" in resumed && resumed.frames.length).toBe(EVENTS_RING_MAX_FRAMES - 1)
    expect("frames" in resumed && resumed.frames[0]!.seq).toBe(oldest + 1)
  })

  it(`keeps at most ${EVENTS_RING_MAX_BYTES} serialized bytes, evicting the oldest`, () => {
    const ring = createEventsRing({ epoch: 2 })
    const body = "x".repeat(800_000)
    for (let i = 0; i < 4; i++) {
      ring.append({
        type: "conv-turn-appended",
        at: AT,
        conversationId: `c${i}`,
        role: "user",
        contentPreview: body,
      })
    }
    expect(ring.byteSize).toBeLessThanOrEqual(EVENTS_RING_MAX_BYTES)
    expect(ring.size).toBe(2)
    expect(ring.since("2-2")).toEqual({ gap: "evicted" })
    const resumed = ring.since("2-3")
    expect("frames" in resumed && resumed.frames.map(f => f.seq)).toEqual([4])
  })

  it("shares one ring and one bus listener per event bus", () => {
    const events = createRuntimeEvents()
    const onAny = vi.spyOn(events, "onAny")
    const first = eventsRingFor(events)
    const second = eventsRingFor(events)
    expect(second).toBe(first)
    expect(onAny).toHaveBeenCalledTimes(1)

    events.emit(state("s1"))
    expect(first.size).toBe(1)
  })
})
