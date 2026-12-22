import { type IncomingMessage, type ServerResponse } from "node:http"
import type { RuntimeEvent, RuntimeEvents } from "../../events.js"
import { writeSseHead } from "../../sse-headers.js"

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

/**
 * `GET /events` — SSE stream of RuntimeEvents, optionally narrowed by
 * `?types=session.,approval.`. The subscriber plumbing lives here so later
 * stream features (cursor/resume) have a single home.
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
  writeSseHead(res)
  res.write(`: connected\n\n`)
  const off = deps.events.onAny((ev: RuntimeEvent) => {
    if (matches && !matches(ev)) return
    res.write(`data: ${JSON.stringify(ev)}\n\n`)
  })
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
