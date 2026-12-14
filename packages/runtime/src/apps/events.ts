/**
 * App events: an app declares `events:` in APP.md, its imported MCP server may
 * emit them with the AIP-76 envelope (`notifications/events/event`), and the
 * daemon republishes the accepted ones on its bus as `app:event`.
 *
 * The router is the trust boundary. The upstream server is not trusted, so a
 * notification is accepted only when: the app declared that name, the payload
 * fits the size bound, the `eventId` was not seen recently, and the app is
 * under its rate limit. Everything else is dropped and logged.
 */

import type { AppEventDecl } from "@agentproto/app"
import type { AppEvent } from "../sessions/event-bus.js"

/** Method an imported server uses to emit an app event (AIP-76 envelope). */
export const APP_EVENT_NOTIFICATION_METHOD = "notifications/events/event"

/** Largest accepted `data`, as serialized JSON bytes. */
export const APP_EVENT_MAX_DATA_BYTES = 16 * 1024
/** Per-app rate limit: at most this many events per window. */
export const APP_EVENT_RATE_LIMIT = 30
export const APP_EVENT_RATE_WINDOW_MS = 10_000
/** Longest accepted `eventId`, in bytes. A longer one is malformed. */
export const APP_EVENT_MAX_ID_BYTES = 256
/** How many recent `eventId`s are remembered per app for deduplication. */
const DEDUPE_WINDOW = 256

export type AppEventDropReason = "undeclared" | "malformed" | "oversized" | "duplicate" | "rate-limited"

export interface AppEventRouterOptions {
  /** The declared events of an installed app; undefined = unknown app. */
  declared: (appId: string) => readonly AppEventDecl[] | undefined
  publish: (ev: AppEvent) => void
  /** Called for every dropped notification. Defaults to `console.warn`. */
  onDrop?: (info: { appId: string; name: string | undefined; reason: AppEventDropReason; detail?: string }) => void
  now?: () => number
  maxDataBytes?: number
  rateLimit?: number
  rateWindowMs?: number
}

export interface AppEventRouter {
  /** Handle the `params` of one notification coming from `appId`'s server. */
  accept(appId: string, params: unknown): boolean
}

export function createAppEventRouter(options: AppEventRouterOptions): AppEventRouter {
  const now = options.now ?? Date.now
  const maxBytes = options.maxDataBytes ?? APP_EVENT_MAX_DATA_BYTES
  const limit = options.rateLimit ?? APP_EVENT_RATE_LIMIT
  const windowMs = options.rateWindowMs ?? APP_EVENT_RATE_WINDOW_MS
  const warn =
    options.onDrop ??
    (i => console.warn(`[app-events] dropped ${i.appId}/${i.name ?? "?"}: ${i.reason}${i.detail ? ` (${i.detail})` : ""}`))
  const seen = new Map<string, Set<string>>()
  const stamps = new Map<string, number[]>()

  return {
    accept(appId, params) {
      const p = typeof params === "object" && params !== null ? (params as Record<string, unknown>) : {}
      const name = typeof p.name === "string" ? p.name : undefined
      const drop = (reason: AppEventDropReason, detail?: string): false => {
        warn({ appId, name, reason, ...(detail !== undefined ? { detail } : {}) })
        return false
      }
      if (name === undefined) return drop("malformed", "missing name")
      const decl = options.declared(appId)?.find(e => e.name === name)
      if (!decl) return drop("undeclared")
      // The AIP-76 envelope requires an `eventId`, and AIP-71 makes it the occurrence id of a reaction.
      const eventId = typeof p.eventId === "string" && p.eventId !== "" ? p.eventId : undefined
      if (eventId === undefined) return drop("malformed", "missing or empty eventId")
      if (Buffer.byteLength(eventId, "utf8") > APP_EVENT_MAX_ID_BYTES) {
        return drop("malformed", `eventId over ${APP_EVENT_MAX_ID_BYTES} bytes`)
      }
      let bytes = 0
      try {
        bytes = p.data === undefined ? 0 : Buffer.byteLength(JSON.stringify(p.data) ?? "", "utf8")
      } catch {
        return drop("malformed", "data is not JSON serializable")
      }
      if (bytes > maxBytes) return drop("oversized", `${bytes} > ${maxBytes} bytes`)
      if (seen.get(appId)?.has(eventId)) return drop("duplicate", eventId)

      const t = now()
      const recent = (stamps.get(appId) ?? []).filter(s => t - s < windowMs)
      if (recent.length >= limit) {
        stamps.set(appId, recent)
        return drop("rate-limited", `${limit} per ${windowMs} ms`)
      }
      recent.push(t)
      stamps.set(appId, recent)
      const ids = seen.get(appId) ?? new Set<string>()
      ids.add(eventId)
      if (ids.size > DEDUPE_WINDOW) ids.delete(ids.values().next().value as string)
      seen.set(appId, ids)
      options.publish({
        type: "app:event",
        appId,
        name,
        eventId,
        urgency: decl.urgency ?? "next-turn",
        data: p.data,
        ts: new Date(t).toISOString(),
      })
      return true
    },
  }
}
