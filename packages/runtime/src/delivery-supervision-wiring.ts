/**
 * Daemon glue for delivery supervision (AIP-60 feeds, AIP-76): builds the
 * supervisor over the shared feed registry, the inbound journal and the
 * GitHub webhook provider, routes its alerts, and exposes a health view for
 * `daemon_health` and `sentinel_list`. Never started unless enabled: a check
 * makes real GitHub calls.
 */

import {
  createDeliverySupervisor,
  createIngressAlertRouter,
  type DeliverySupervisor,
  type FeedRecord,
  type FeedHealthView,
  type FeedRegistry,
  type IngressAlert,
  type SentinelProviderHandle,
} from "@agentproto/sentinel"

import type { InboundJournal } from "./inbound-journal.js"

export type { FeedHealthView }

export interface DeliverySupervisionHealth {
  enabled: boolean
  feeds: FeedHealthView[]
  recentAlerts: IngressAlert[]
}

export interface DeliverySupervisionWiring {
  supervisor: DeliverySupervisor
  health(): DeliverySupervisionHealth
  feedHealth(): FeedHealthView[]
  start(): void
  stop(): void
  /** True while the periodic check is scheduled. */
  isRunning(): boolean
}

export interface DeliverySupervisionWiringOptions {
  /** The `daemon.deliverySupervision` config block: the daemon passes it as read. */
  config?: { enabled?: boolean; alertSessionId?: string }
  feeds: FeedRegistry
  journal: InboundJournal
  resolveProvider: (slug: string) => Promise<SentinelProviderHandle | null>
  /** Deliver a notice to the alert session. */
  sendToSession?: (sessionId: string, text: string) => Promise<void> | void
  nowMs?: () => number
  log?: (line: string) => void
}

const MAX_RECENT_ALERTS = 20
const JOURNAL_SCAN_LIMIT = 5000

export function wireDeliverySupervision(opts: DeliverySupervisionWiringOptions): DeliverySupervisionWiring {
  const enabled = opts.config?.enabled === true
  const alertSessionId = opts.config?.alertSessionId
  const recent: IngressAlert[] = []
  const route =
    alertSessionId && opts.sendToSession
      ? ({ kind: "session", sessionId: alertSessionId } as const)
      : ({ kind: "event" } as const)
  const onAlert = createIngressAlertRouter({
    route,
    sendToSession: (id, text) => opts.sendToSession?.(id, text),
    emit: alert => {
      recent.push(alert)
      if (recent.length > MAX_RECENT_ALERTS) recent.shift()
    },
  })
  const supervisor = createDeliverySupervisor({
    feeds: opts.feeds,
    // Only GitHub feeds have a supervised adapter today.
    // Only a feed with a hook subscription is the webhook provider's: a
    // subscription-less github feed (poller) has no delivery history to read.
    adapter: async (feed: FeedRecord) =>
      feed.source === "github" && feed.subscription ? ((await opts.resolveProvider("webhook")) ?? undefined) : undefined,
    journal: opts.journal,
    // Feeds the silence detector, which only runs for a source without
    // `deliveryHealth` (not the webhook provider wired here). A last success
    // older than the scanned window reads as undefined: revisit the bound when
    // such an adapter is wired.
    lastIngressAt: feed => {
      const routeKey = feed.subscription?.routeKey
      if (!routeKey) return undefined
      // Newest first, bounded: a quiet feed must not cost a scan of the whole journal.
      const list = opts.journal.list()
      for (let i = list.length - 1; i >= Math.max(0, list.length - JOURNAL_SCAN_LIMIT); i--) {
        const e = list[i]!
        if (e.status >= 200 && e.status < 300 && e.route.includes(routeKey)) return e.ts
      }
      return undefined
    },
    onAlert,
    ...(opts.nowMs ? { nowMs: opts.nowMs } : {}),
    ...(opts.log ? { log: opts.log } : {}),
  })
  const feedHealth = (): FeedHealthView[] =>
    opts.feeds.list().map(f => {
      const supervision = supervisor.status(f.key)
      return {
        feedKey: f.key,
        state: f.state,
        stateSince: f.stateSince,
        ...(f.lastCheckAt ? { lastCheckAt: f.lastCheckAt } : {}),
        ...(supervision ? { supervision } : {}),
      }
    })
  return {
    supervisor,
    feedHealth,
    health: () => ({ enabled, feeds: feedHealth(), recentAlerts: [...recent] }),
    start: () => {
      if (!enabled) return
      supervisor.start()
    },
    stop: () => {
      supervisor.stop()
    },
    isRunning: () => supervisor.isRunning(),
  }
}
