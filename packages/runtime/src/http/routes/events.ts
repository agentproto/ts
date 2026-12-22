import { type IncomingMessage, type ServerResponse } from "node:http"
import type { RuntimeEvent, RuntimeEvents } from "../../events.js"
import { writeSseHead } from "../../sse-headers.js"
import {
  eventsRingFor,
  type EventsRingGapReason,
  type EventsRingLiveFrame,
} from "../events-ring.js"

/** Keep-alive comment interval on the `/events` bus SSE (as the other SSE
 *  routes: well under every relay's idle cut, e.g. the tunnel's 120s). */
export const EVENTS_KEEPALIVE_MS = 25_000

export interface EventsRouteDeps {
  events: RuntimeEvents
  /** Browser drive-by guard. Returns true when it answered 403. */
  guardBrowserOrigin: (req: IncomingMessage, res: ServerResponse) => boolean
  /** Bearer gate. Returns false when it answered 401. */
  authorize: (req: IncomingMessage, res: ServerResponse) => boolean
  /** Test override for the keep-alive interval. */
  keepAliveMs?: number
}

export type EventTypeMatcher = (ev: RuntimeEvent) => boolean

/** Synthetic frame sent before going live when a cursor cannot be resumed. */
export interface EventsGapFrame {
  type: "gap"
  at: string
  reason: EventsRingGapReason
}

/**
 * Parse the `types` query parameter into a frame predicate.
 *
 * Comma-separated entries; an entry ending in `.` or `:` matches every type
 * with that prefix, anything else matches that exact type. No parameter (or
 * an empty one) accepts every frame. Unknown entries simply match nothing.
 */
export function parseEventTypesFilter(
  raw: string | null,
): EventTypeMatcher | undefined {
  if (raw === null) return undefined
  const entries = raw
    .split(",")
    .map(s => s.trim())
    .filter(s => s.length > 0)
  if (entries.length === 0) return undefined
  const exact = new Set<string>()
  const prefixes: string[] = []
  for (const entry of entries) {
    if (entry.endsWith(".") || entry.endsWith(":")) prefixes.push(entry)
    else exact.add(entry)
  }
  return ev =>
    exact.has(ev.type) || prefixes.some(prefix => ev.type.startsWith(prefix))
}

function readLastEventId(req: IncomingMessage, url: URL): string | null {
  const rawHeader = req.headers["last-event-id"]
  const header = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader
  if (typeof header === "string" && header.trim().length > 0) return header.trim()
  const query = url.searchParams.get("lastEventId")
  if (typeof query === "string" && query.trim().length > 0) return query.trim()
  return null
}

/**
 * `GET /events` — SSE stream of RuntimeEvents, optionally narrowed by
 * `?types=session.,approval.`. Every stored frame carries an `id: <epoch>-<seq>`
 * line and is kept in the shared bounded ring; a reconnect with
 * `Last-Event-ID` (or `?lastEventId=`) replays the frames after that id, or
 * emits one `gap` frame first when the cursor is from another epoch or was
 * evicted. `remote-log` diagnostics are never stored and carry no id.
 */
export function handleEvents(
  req: IncomingMessage,
  res: ServerResponse,
  deps: EventsRouteDeps,
): void {
  if (deps.guardBrowserOrigin(req, res)) return
  if (!deps.authorize(req, res)) return
  const url = new URL(req.url ?? "/events", "http://localhost")
  const matches = parseEventTypesFilter(url.searchParams.get("types"))
  const cursor = readLastEventId(req, url)
  const ring = eventsRingFor(deps.events)
  writeSseHead(res)
  res.write(`: connected\n\n`)

  const send = (live: EventsRingLiveFrame): void => {
    const { event, frame } = live
    if (matches && !matches(event)) return
    if (frame) res.write(`id: ${frame.id}\ndata: ${frame.json}\n\n`)
    else res.write(`data: ${JSON.stringify(event)}\n\n`)
  }

  // Subscribe before replaying so frames emitted during replay are buffered
  // (never lost or interleaved), then flushed after replay with seq dedupe.
  let live = false
  const pending: EventsRingLiveFrame[] = []
  const off = ring.subscribe(liveFrame => {
    if (!live) {
      pending.push(liveFrame)
      return
    }
    send(liveFrame)
  })

  let lastSentSeq = 0
  if (cursor !== null) {
    const resume = ring.since(cursor)
    if ("gap" in resume) {
      const gap: EventsGapFrame = {
        type: "gap",
        at: new Date().toISOString(),
        reason: resume.gap,
      }
      res.write(`data: ${JSON.stringify(gap)}\n\n`)
    } else {
      for (const frame of resume.frames) {
        lastSentSeq = Math.max(lastSentSeq, frame.seq)
        if (matches && !matches(frame.event)) continue
        res.write(`id: ${frame.id}\ndata: ${frame.json}\n\n`)
      }
    }
  }

  // Drain in batches: a write can synchronously emit another event into
  // `pending`, which the next pass catches before going live.
  for (;;) {
    if (pending.length === 0) break
    const batch = pending.splice(0)
    for (const liveFrame of batch) {
      const frame = liveFrame.frame
      if (frame) {
        if (frame.seq <= lastSentSeq) continue
        lastSentSeq = Math.max(lastSentSeq, frame.seq)
      }
      send(liveFrame)
    }
  }
  live = true

  // Same 25s keep-alive comment as the other SSE routes. The bus can be
  // silent for minutes, and relays cut a quiet stream: the tunnel server's
  // inter-chunk idle bound (120s on `serve --connect` and pairing channels),
  // proxies, and the rendezvous idle timeout.
  const ping = setInterval(() => {
    try {
      res.write(`: keep-alive\n\n`)
    } catch {
      clearInterval(ping)
    }
  }, deps.keepAliveMs ?? EVENTS_KEEPALIVE_MS)
  req.on("close", () => {
    clearInterval(ping)
    off()
  })
}
