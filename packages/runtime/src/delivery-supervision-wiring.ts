/**
 * Daemon glue for delivery supervision (AIP-60 feeds, AIP-76): builds the
 * supervisor over the shared feed registry, the inbound journal and the
 * GitHub webhook provider, routes its alerts, and exposes a health view for
 * `daemon_health` and `sentinel_list`. Never started unless enabled: a check
 * makes real GitHub calls.
 */

import {
  createDeliverySupervisor,
  createFeedContinuity,
  type ContinuityResult,
  type FeedGap,
  type FeedContinuity,
  type SentinelEvent,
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
  /** A verified request reached the feed behind this hook key (persists `lastIngressAt`). */
  noteIngress(hookKey: string): void
  /** Re-evaluate every feed against the current address (boot, tunnel change, proof change).
   *  Concurrent calls collapse into one run plus one trailing run. A no-op unless enabled. */
  evaluate(options?: { boot?: boolean }): Promise<ContinuityResult[]>
  readonly continuity: FeedContinuity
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
  /** Is a public address designated right now? Absent = assume yes. */
  hasAddress?: () => boolean
  /** True while the autostart tunnels are still being relaunched. */
  restoring?: () => boolean
  /** Why no address resolved when it is an ambiguity, not an absence. */
  noAddressReason?: () => string | undefined
  /** Does that address provably reach this daemon? Absent = assume yes. */
  addressProven?: () => boolean
  /** Re-attach sentinels whose attach was tolerated without an address. */
  resumeAttach?: () => Promise<unknown>
  /** Hand events recovered by a snapshot to the feed's subscribers. */
  deliverReplayed?: (feed: FeedRecord, events: readonly SentinelEvent[]) => Promise<void> | void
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
  const hasAddress = opts.hasAddress ?? (() => true)
  // Held while the address is down: redelivering into it only burns the attempt budget.
  let continuityRef: FeedContinuity | undefined
  const supervisor = createDeliverySupervisor({
    feeds: opts.feeds,
    hold: feed => continuityRef?.isHeld(feed) ?? false,
    // A feed with a subscription belongs to its source's provider: GitHub hooks
    // to the webhook provider (delivery history), generic `hook:` feeds to the
    // generic provider (silence detector only, no source call). A
    // subscription-less github feed (poller) has no delivery history to read.
    adapter: async (feed: FeedRecord) => {
      if (!feed.subscription) return undefined
      if (feed.source === "github") return (await opts.resolveProvider("webhook")) ?? undefined
      if (feed.source === "hook") return (await opts.resolveProvider("generic-webhook")) ?? undefined
      return undefined
    },
    journal: opts.journal,
    // Feeds the silence detector, which only runs for a source without
    // `deliveryHealth` (the generic provider; the webhook provider has its own history). A last success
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
  const webhookAdapter = async (feed: FeedRecord) =>
    feed.source === "github" && feed.subscription ? ((await opts.resolveProvider("webhook")) ?? undefined) : undefined
  const continuity = createFeedContinuity({
    feeds: opts.feeds,
    supervisor,
    adapter: webhookAdapter,
    // The poller is the one able to snapshot a repository scope.
    snapshotAdapter: async feed => (feed.source === "github" ? ((await opts.resolveProvider("local-gh")) ?? undefined) : undefined),
    hasAddress,
    ...(opts.restoring ? { restoring: opts.restoring } : {}),
    ...(opts.noAddressReason ? { noAddressReason: opts.noAddressReason } : {}),
    ...(opts.addressProven ? { addressProven: opts.addressProven } : {}),
    repoint: async () => {
      const provider = (await opts.resolveProvider("webhook")) as { repointAll?: () => Promise<unknown> } | null
      await provider?.repointAll?.()
    },
    ...(opts.resumeAttach ? { resumeAttach: opts.resumeAttach } : {}),
    ...(opts.deliverReplayed ? { deliverReplayed: opts.deliverReplayed } : {}),
    notifyGap: (feed, gap: FeedGap) => {
      const text = `[ingress.gap] ${feed.key}: history from ${gap.from} to ${gap.to} could not be recovered from the source${gap.retentionMs !== undefined ? ` (it keeps ${Math.round(gap.retentionMs / 3_600_000)} h)` : ""}; ${gap.snapshotEvents} event(s) recovered from a snapshot`
      onAlert({ kind: "ingress.gap", feedKey: feed.key, at: new Date((opts.nowMs ?? Date.now)()).toISOString(), state: feed.state, reason: text })
    },
    ...(opts.nowMs ? { nowMs: opts.nowMs } : {}),
    ...(opts.log ? { log: opts.log } : {}),
  })
  continuityRef = continuity
  let evaluating: Promise<ContinuityResult[]> | undefined
  let again = false
  // A boot evaluation that had to wait for the address proof is replayed as a boot
  // evaluation once it can proceed (a feed healthy on paper is caught up then).
  let bootPending = false
  const evaluate = (options?: { boot?: boolean }): Promise<ContinuityResult[]> => {
    if (!enabled) return Promise.resolve([])
    if (options?.boot) bootPending = true
    if (evaluating) {
      again = true
      return evaluating
    }
    const asBoot = bootPending
    evaluating = continuity
      .evaluate({ boot: asBoot })
      .then(results => {
        if (asBoot && !results.some(r => r.action === "waiting" && r.reason === "unproven")) bootPending = false
        return results
      })
      .catch(err => {
        // A failed pass must not leave every later evaluation in boot mode.
        bootPending = false
        opts.log?.(`[feed-continuity] evaluation failed: ${err instanceof Error ? err.message : String(err)}`)
        return [] as ContinuityResult[]
      })
      .finally(() => {
        evaluating = undefined
        if (again) {
          again = false
          void evaluate()
        }
      })
    return evaluating
  }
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
    continuity,
    evaluate,
    noteIngress: hookKey => {
      const feed = opts.feeds.getByRouteKey(hookKey)
      if (feed) continuity.noteIngress(feed.key)
    },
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

/** Hand events recovered for a feed to the sentinels watching its scope (as the
 *  events come: already marked `replayed`); the runtime's own matching decides
 *  what each one receives. */
export async function deliverToFeedWatchers(
  sentinels: readonly { id: string; spec: { match: readonly { subject: string }[] } }[],
  runtime: { deliverPushed(sentinelId: string, events: readonly SentinelEvent[]): Promise<unknown> },
  feed: FeedRecord,
  events: readonly SentinelEvent[],
): Promise<void> {
  for (const sentinel of sentinels) {
    const watches = sentinel.spec.match.some(c => c.subject === feed.key || c.subject.startsWith(`${feed.key}#`) || c.subject.startsWith(`${feed.key}*`))
    if (watches) await runtime.deliverPushed(sentinel.id, events)
  }
}
