/**
 * `generic-webhook` — a sentinel provider for any HTTP emitter that can sign
 * its requests (AIP-60, feeds; AIP-76 for the alert vocabulary).
 *
 * It exists to show that nothing in the feed layer is specific to one source:
 * the feed registry, the inbound journal, the natural-key window, the delivery
 * supervisor and the alerts are driven only by the optional capabilities an
 * adapter declares. This adapter declares the minimum:
 *
 *   - `feedKey` / `naturalKey` / `retentionMs: 0`,
 *   - NO `deliveryHealth`, NO `redeliver`, NO `catchUp`, NO `snapshotPoll`,
 *   - `expectedCadenceMs` only when the operator declares one.
 *
 * What the system can promise for such a source (and nothing more): the
 * address is proven to be ours, every request is journaled, a known outage is
 * recorded as a gap, and a silent death of the emitter is detected only when a
 * cadence was declared. Without a cadence the feed is shown `unverified`, never
 * `healthy`.
 *
 * Contract with the emitter, per request to `/inbound/sentinel-<routeKey>`:
 *   - `X-Hub-Signature-256: sha256=<hex HMAC-SHA256 of the raw body>` with the
 *     feed secret. The signature is mandatory: there is no unsigned mode.
 *   - `X-Delivery-Id`: unique id of the delivery (stable across the emitter's
 *     own retries). Used as the event id, the journal id and the natural key.
 *   - `X-Event-Type` (or a string `type` in the JSON body): what happened.
 *   - the body is a JSON object.
 *
 * Subjects: `hook:<name>` (`hook:<name>*` and `hook:<name>#<ref>` also match
 * the feed). The route key and secret live in the feed registry
 * (`sentinel-feeds.json`, mode 0600, `subscription.secret`): that file is where
 * the operator reads the secret to configure the emitter; it is never put in a
 * handle or a tool output.
 */

import { randomBytes } from "node:crypto"

import { sentinelPlatform } from "../platform.js"
import { resolveSentinelPublicUrl, type SentinelPublicUrl } from "../sentinel-public-url.js"
import { getSharedFeedRegistry, type FeedRecord, type FeedRegistry } from "../sentinel-feeds.js"
import {
  type DeliveryPreference,
  type SentinelCreateContext,
  type SentinelEvent,
  type SentinelHandle,
  type SentinelProviderHandle,
  type SentinelSpec,
} from "./types.js"

export const GENERIC_WEBHOOK_SLUG = "generic-webhook"
export const GENERIC_WEBHOOK_SCHEME = "hook"

const SPEC_SUBJECT_RE = /^hook:([A-Za-z0-9][A-Za-z0-9._-]*)(?:#[^\s*]+|\*)?$/
const EVENT_TYPE_RE = /^[a-z0-9][a-z0-9_-]*(?:\.[a-z0-9][a-z0-9_-]*)*$/

export const genericFeedKey = (name: string): string => `${GENERIC_WEBHOOK_SCHEME}:${name}`

/** The `hook:<name>` feed a spec belongs to, when all its clauses sit on one name. */
export function genericFeedKeyOfSpec(spec: { match: ReadonlyArray<{ subject: string }> }): string | undefined {
  const names = new Set(spec.match.map(c => SPEC_SUBJECT_RE.exec(c.subject)?.[1]))
  if (names.size !== 1) return undefined
  const [name] = [...names]
  return name ? genericFeedKey(name) : undefined
}

export interface GenericWebhookProviderOptions {
  /** Feed registry. Default: the process-wide shared one. */
  feeds?: FeedRegistry
  /** Minimum rhythm the emitter is declared to keep, in ms. Absent = the feed
   *  stays `unverified`. */
  expectedCadenceMs?: number
  /** The daemon's public address (the designated entry, like the `webhook`
   *  provider). Default: the shared resolver. Only used to tell the operator where
   *  to point the emitter (`handle.state.url`) and refreshed by `attach`. */
  publicUrl?: () => SentinelPublicUrl | undefined
  nowMs?: () => number
}

export interface GenericWebhookSentinelProvider extends SentinelProviderHandle {
  /** Last time a verified request reached the feed (silence detector input for
   *  `createDeliverySupervisor({ lastIngressAt })`). In memory: after a restart
   *  the supervisor falls back to the time the feed was first watched. */
  lastIngressAt(feed: Pick<FeedRecord, "key">): number | undefined
}

function headerValue(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === name) return Array.isArray(v) ? v[0] : v
  }
  return undefined
}

export function genericWebhookSentinelProvider(opts: GenericWebhookProviderOptions = {}): GenericWebhookSentinelProvider {
  const nowMs = opts.nowMs ?? Date.now
  const feeds = (): FeedRegistry => opts.feeds ?? getSharedFeedRegistry()
  const lastIngress = new Map<string, number>()
  const currentOrigin = (): string | undefined => (opts.publicUrl ?? resolveSentinelPublicUrl)()?.url

  const routeKeyOf = (handle: SentinelHandle): string | undefined => {
    const k = handle.state?.hookKey
    return typeof k === "string" && k ? k : undefined
  }

  const feedKeyOrThrow = (spec: SentinelSpec): string => {
    const key = genericFeedKeyOfSpec(spec)
    if (!key) {
      throw new Error(`${GENERIC_WEBHOOK_SLUG}: every match clause must be "hook:<name>" (optionally "hook:<name>*" or "hook:<name>#<ref>") on a single name`)
    }
    return key
  }

  return {
    slug: GENERIC_WEBHOOK_SLUG,
    name: "Generic signed webhook",
    version: "0.1.0",
    description:
      "Push-only watcher over any HTTP emitter that signs its requests (HMAC-SHA256, mandatory). " +
      "No delivery history: silence is detected only if an expected cadence is declared, otherwise the feed is shown unverified.",
    requiresSetup: false,
    capabilities: {
      subjects: [GENERIC_WEBHOOK_SCHEME],
      push: true,
      poll: false,
      durable: false,
      needsPublicUrl: true,
      requiresAuth: false,
      typicalLatencyMs: 500,
    },
    feedKey: genericFeedKeyOfSpec,
    naturalKey(event): readonly string[] | undefined {
      const m = SPEC_SUBJECT_RE.exec(event.subject)
      return m ? [`${genericFeedKey(m[1]!)}:${event.id}`] : undefined
    },
    retentionMs: 0,
    ...(opts.expectedCadenceMs ? { expectedCadenceMs: opts.expectedCadenceMs } : {}),

    async check() {
      return true
    },

    async create(spec: SentinelSpec, delivery: DeliveryPreference, ctx?: SentinelCreateContext): Promise<SentinelHandle> {
      if (delivery.mode !== "push") throw new Error(`${GENERIC_WEBHOOK_SLUG}: push only, this source cannot be polled`)
      const feedKey = feedKeyOrThrow(spec)
      const reg = feeds()
      return reg.withLock(feedKey, async () => {
        const feed = reg.ensure(feedKey)
        const sub = feed.subscription ? { ...feed.subscription } : {
          routeKey: randomBytes(16).toString("hex"),
          hookId: 0,
          secret: randomBytes(32).toString("hex"),
          origin: currentOrigin() ?? "",
        }
        const origin = currentOrigin()
        if (origin && sub.origin !== origin) sub.origin = origin
        const subscribers = ctx?.sentinelId && !feed.subscribers.includes(ctx.sentinelId) ? [...feed.subscribers, ctx.sentinelId] : feed.subscribers
        reg.put({ ...feed, subscription: sub, subscribers })
        return {
          provider: GENERIC_WEBHOOK_SLUG,
          state: { hookKey: sub.routeKey, feedKey, ...(ctx?.sentinelId ? { sentinelId: ctx.sentinelId } : {}), ...(sub.origin ? { url: `${sub.origin}/inbound/sentinel-${sub.routeKey}` } : {}) },
        }
      })
    },

    /** After a restart or an address change: point the stored origin and the
     *  instructions URL at the current public address. */
    async attach(handle: SentinelHandle): Promise<SentinelHandle> {
      const origin = currentOrigin()
      const feedKey = typeof handle.state?.feedKey === "string" ? handle.state.feedKey : undefined
      if (!origin || !feedKey) return handle
      const reg = feeds()
      return reg.withLock(feedKey, async () => {
        const feed = reg.get(feedKey)
        if (!feed?.subscription) return handle
        if (feed.subscription.origin !== origin) reg.put({ ...feed, subscription: { ...feed.subscription, origin } })
        return { ...handle, state: { ...handle.state, url: `${origin}/inbound/sentinel-${feed.subscription.routeKey}` } }
      })
    },

    async cancel(handle: SentinelHandle): Promise<void> {
      const feedKey = typeof handle.state?.feedKey === "string" ? handle.state.feedKey : undefined
      if (!feedKey) return
      const reg = feeds()
      await reg.withLock(feedKey, async () => {
        const feed = reg.get(feedKey)
        if (!feed) return
        // The feed is shared: the holder list is not tracked per sentinel id in
        // the handle, so the last cancel (no other sentinel left) drops it.
        const id = typeof handle.state?.sentinelId === "string" ? handle.state.sentinelId : undefined
        const subscribers = id ? feed.subscribers.filter(s => s !== id) : feed.subscribers
        if (subscribers.length === 0) reg.remove(feedKey)
        else reg.put({ ...feed, subscribers })
      })
    },

    async status(handle) {
      const routeKey = routeKeyOf(handle)
      const known = routeKey ? feeds().list().some(f => f.subscription?.routeKey === routeKey) : false
      return known ? { ok: true } : { ok: false, detail: "feed not found" }
    },

    parseInbound(req, handle): { ok: true; events: SentinelEvent[] } | { ok: false; reason: string } {
      const routeKey = routeKeyOf(handle)
      const feed = routeKey ? feeds().getByRouteKey(routeKey) : undefined
      if (!feed?.subscription) return { ok: false, reason: "unknown_hook" }

      // Mandatory: an unsigned or wrongly signed request never reaches a sentinel.
      const verified = sentinelPlatform().webhookDelivery.verifyInboundSignature("sentinel", {
        rawBody: req.rawBody,
        headers: req.headers,
        secret: feed.subscription.secret,
        nowMs: nowMs(),
      })
      if (!verified.ok) return { ok: false, reason: verified.reason.startsWith("missing") ? "missing_signature" : "bad_signature" }
      lastIngress.set(feed.key, nowMs())

      const deliveryId = headerValue(req.headers, "x-delivery-id")?.trim()
      if (!deliveryId) return { ok: false, reason: "missing_delivery_header" }

      let payload: unknown
      try {
        payload = JSON.parse(req.rawBody)
      } catch {
        return { ok: false, reason: "invalid_json" }
      }
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return { ok: false, reason: "invalid_payload" }
      const body = payload as Record<string, unknown>

      const rawType = headerValue(req.headers, "x-event-type")?.trim() ?? (typeof body.type === "string" ? body.type : undefined)
      if (!rawType) return { ok: false, reason: "missing_event_type" }
      const eventType = rawType.toLowerCase()
      if (!EVENT_TYPE_RE.test(eventType)) return { ok: false, reason: "invalid_event_type" }

      const ref = typeof body.ref === "string" || typeof body.ref === "number" ? String(body.ref) : undefined
      const base = `${GENERIC_WEBHOOK_SCHEME}:${feed.scope}`
      const subject = ref && /^[^\s*#]+$/.test(ref) ? `${base}#${ref}` : base
      const event: SentinelEvent = {
        specversion: "1.0",
        id: deliveryId.slice(0, 200),
        source: "//agentproto.local/sentinel/generic-webhook",
        type: `${GENERIC_WEBHOOK_SCHEME}.${eventType}`,
        subject,
        subjects: subject === base ? [base] : [subject, base],
        time: new Date(nowMs()).toISOString(),
        datacontenttype: "application/json",
        summary: `${eventType} on ${feed.scope}`,
        data: { feed: feed.key, payload: body },
        terminal: false,
      }
      return { ok: true, events: [event] }
    },

    defaultTypes(subject: string): string[] {
      return SPEC_SUBJECT_RE.test(subject) ? [`${GENERIC_WEBHOOK_SCHEME}.*`] : []
    },

    lastIngressAt: feed => lastIngress.get(feed.key),
  }
}
