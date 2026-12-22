/**
 * In-memory replay ring behind `GET /events` (`Last-Event-ID` / `?lastEventId=`).
 *
 * One ring exists per runtime event bus (created once per server) and is fed by
 * ONE `onAny` listener. Every stored frame gets an SSE id
 * `<epoch>-<seq>`, where `epoch` is the ring creation time in ms and `seq`
 * increases by one per stored frame. `remote-log` frames are diagnostics:
 * they are forwarded to live subscribers without an id and never stored, so
 * they cannot evict useful frames.
 *
 * The ring is bounded by construction: it keeps the last `maxFrames` frames
 * or `maxBytes` serialized bytes, whichever comes first.
 */

import type { RuntimeEvent, RuntimeEvents } from "../events.js"

export const EVENTS_RING_MAX_FRAMES = 1000
export const EVENTS_RING_MAX_BYTES = 2 * 1024 * 1024

export interface EventsRingFrame {
  /** Monotonic per-ring frame sequence (starts at 1). */
  seq: number
  /** SSE id: `<epoch>-<seq>`. */
  id: string
  event: RuntimeEvent
  /** Serialized JSON payload, shared between replay and live writes. */
  json: string
  /** UTF-8 byte length of `json`. */
  bytes: number
}

export type EventsRingGapReason = "restart" | "evicted"

export type EventsRingSince =
  | { frames: EventsRingFrame[] }
  | { gap: EventsRingGapReason }

export interface EventsRingOptions {
  /** Epoch in ms; defaults to `now()` (Date.now). */
  epoch?: number
  now?: () => number
  maxFrames?: number
  maxBytes?: number
}

export interface EventsRingLiveFrame {
  event: RuntimeEvent
  /** Null for frames that are not stored (`remote-log`). */
  frame: EventsRingFrame | null
}

export interface EventsRing {
  readonly epoch: number
  readonly size: number
  readonly byteSize: number
  /** Sequence of the newest stored frame (0 before any stored frame). */
  readonly lastSeq: number
  /**
   * Serialize/store `event` and notify live subscribers. Returns the stored
   * frame, or null for an unstored diagnostic (`remote-log`).
   */
  append(event: RuntimeEvent): EventsRingFrame | null
  /** Frames after `id`, or the gap reason when `id` cannot be resumed. */
  since(id: string): EventsRingSince
  /** Subscribe to live frames (stored with their frame, or unstored with null). */
  subscribe(listener: (live: EventsRingLiveFrame) => void): () => void
}

export function formatEventsFrameId(epoch: number, seq: number): string {
  return `${epoch}-${seq}`
}

function parseEventsFrameId(id: string): { epoch: number; seq: number } | null {
  const match = /^(\d+)-(\d+)$/.exec(id)
  if (!match) return null
  const epoch = Number(match[1])
  const seq = Number(match[2])
  if (!Number.isSafeInteger(epoch) || !Number.isSafeInteger(seq)) return null
  return { epoch, seq }
}

export function createEventsRing(opts: EventsRingOptions = {}): EventsRing {
  const epoch = opts.epoch ?? (opts.now ?? Date.now)()
  const maxFrames = opts.maxFrames ?? EVENTS_RING_MAX_FRAMES
  const maxBytes = opts.maxBytes ?? EVENTS_RING_MAX_BYTES

  const frames: EventsRingFrame[] = []
  const listeners = new Set<(live: EventsRingLiveFrame) => void>()
  let byteSize = 0
  let lastSeq = 0

  function notify(event: RuntimeEvent, frame: EventsRingFrame | null): void {
    for (const listener of [...listeners]) {
      try {
        listener({ event, frame })
      } catch {
        // A subscriber must never break the ring writer (or another subscriber).
      }
    }
  }

  return {
    epoch,
    get size() {
      return frames.length
    },
    get byteSize() {
      return byteSize
    },
    get lastSeq() {
      return lastSeq
    },

    append(event) {
      if (event.type === "remote-log") {
        notify(event, null)
        return null
      }
      const seq = ++lastSeq
      const json = JSON.stringify(event)
      const frame: EventsRingFrame = {
        seq,
        id: formatEventsFrameId(epoch, seq),
        event,
        json,
        bytes: Buffer.byteLength(json, "utf8"),
      }
      frames.push(frame)
      byteSize += frame.bytes
      while (frames.length > maxFrames || byteSize > maxBytes) {
        const dropped = frames.shift()
        if (!dropped) break
        byteSize -= dropped.bytes
      }
      notify(event, frame)
      return frame
    },

    since(id) {
      const parsed = parseEventsFrameId(id)
      if (!parsed) return { gap: "restart" }
      if (parsed.epoch !== epoch) return { gap: "restart" }
      const { seq } = parsed
      if (seq > lastSeq) return { gap: "restart" }
      if (frames.length === 0) {
        return lastSeq > 0 && seq <= lastSeq ? { gap: "evicted" } : { gap: "restart" }
      }
      const oldestSeq = frames[0]!.seq
      if (seq < oldestSeq) return { gap: "evicted" }
      return { frames: frames.filter(frame => frame.seq > seq) }
    },

    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

const ringsByEvents = new WeakMap<RuntimeEvents, EventsRing>()

/**
 * Shared ring for one runtime event bus: created lazily on first use, fed by
 * exactly one `onAny` listener, shared by every `/events` subscriber.
 */
export function eventsRingFor(events: RuntimeEvents): EventsRing {
  const existing = ringsByEvents.get(events)
  if (existing) return existing
  const ring = createEventsRing()
  ringsByEvents.set(events, ring)
  events.onAny(ev => {
    ring.append(ev)
  })
  return ring
}
