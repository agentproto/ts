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
  type FeedRegistry,
  type FeedSupervisionStatus,
  type IngressAlert,
  type SentinelProviderHandle,
} from "@agentproto/sentinel"

import type { InboundJournal } from "./inbound-journal.js"

export interface FeedHealthView {
  feedKey: string
  state: string
  stateSince: string
  lastCheckAt?: string
  supervision?: FeedSupervisionStatus
}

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
}

export interface DeliverySupervisionWiringOptions {
  enabled: boolean
  feeds: FeedRegistry
  journal: InboundJournal
  resolveProvider: (slug: string) => Promise<SentinelProviderHandle | null>
  /** Deliver a notice to the alert session. */
  sendToSession?: (sessionId: string, text: string) => Promise<void> | void
  alertSessionId?: string
  nowMs?: () => number
  log?: (line: string) => void
}

const MAX_RECENT_ALERTS = 20

export function wireDeliverySupervision(opts: DeliverySupervisionWiringOptions): DeliverySupervisionWiring {
  const recent: IngressAlert[] = []
  const route =
    opts.alertSessionId && opts.sendToSession
      ? ({ kind: "session", sessionId: opts.alertSessionId } as const)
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
    adapter: async (feed: FeedRecord) => (feed.source === "github" ? ((await opts.resolveProvider("webhook")) ?? undefined) : undefined),
    journal: opts.journal,
    lastIngressAt: feed => {
      const routeKey = feed.subscription?.routeKey
      if (!routeKey) return undefined
      const list = opts.journal.list()
      for (let i = list.length - 1; i >= 0; i--) {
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
    health: () => ({ enabled: opts.enabled, feeds: feedHealth(), recentAlerts: [...recent] }),
    start: () => {
      if (opts.enabled) supervisor.start()
    },
    stop: () => supervisor.stop(),
  }
}
