/**
 * Delivery supervision of a feed (AIP-60, feeds; alert vocabulary AIP-76).
 *
 * For a source that reports what it sent (`deliveryHealth`), a check lists the
 * source's deliveries since the last check (paged by cursor), crosses them with
 * the daemon's inbound journal and sorts each delivery into: received (2xx),
 * failed or absent because of routing, failed inside the daemon (a 5xx our own
 * handler journaled with its cause), or `unknown` (older than what the journal
 * covers, never reported absent). Every failure and every absence is asked for
 * again (`redeliver`) within a bounded budget; every listing page and every
 * redelivery POST goes through the adapter's `gh` runner, which charges the
 * `EgressMeter`.
 *
 * The health state is a small machine with hysteresis:
 *
 *   healthy ──anomaly──▶ suspect ──2nd anomaly──▶ degraded ──2 clean──▶ recovering ──clean──▶ healthy
 *
 * A daemon-internal failure is redelivered and counted, but never makes the
 * feed suspect; it alerts only under its own threshold. `poll-only` feeds are
 * never touched and never alert. A source with no `deliveryHealth` is judged by
 * its declared `expectedCadenceMs` (silence detector), and shown `unverified`
 * when it has none: its health cannot be proven, so it is never `healthy`.
 *
 * The supervisor keeps only the registry fields that exist (`state`,
 * `stateSince`, `lastCheckAt`); the counters below live in memory.
 */

import type { FeedRecord, FeedRegistry, FeedState } from "./sentinel-feeds.js"
import type { SourceDeliveryRecord, SourceFeedCapabilities } from "./sentinel-providers/types.js"

// ── Journal view ─────────────────────────────────────────────────────────

/** The part of the daemon's inbound journal the supervisor reads. */
export interface IngressJournalView {
  classify(
    id: string,
    deliveredAtMs: number,
  ): {
    class: "seen" | "absent" | "unknown"
    entry?: { status: number; origin: "daemon" | "caller" | "none"; cause: string }
  }
}

// ── Alerts ───────────────────────────────────────────────────────────────

export type IngressAlertKind =
  | "ingress.degraded"
  | "ingress.recovered"
  | "ingress.ownership_lost"
  | "ingress.internal_errors"
  /** History the source could not give back after an outage (retention exceeded). */
  | "ingress.gap"

export interface IngressAlert {
  kind: IngressAlertKind
  feedKey: string
  /** ISO time. */
  at: string
  state: FeedState
  /** Human-readable cause. */
  reason: string
  /** True for the hourly reminder while a feed stays degraded. */
  reminder?: boolean
  /** Failure rate over the last 20 deliveries, after redelivery. */
  failureRate?: number
}

export type IngressAlertRoute =
  | { kind: "session"; sessionId: string }
  /** Event only: listeners of `onAlert` see it, nothing else is sent. */
  | { kind: "event" }

export interface IngressAlertRouterDeps {
  route: IngressAlertRoute
  /** Deliver a notice to a session (the daemon wires its message API here). */
  sendToSession(sessionId: string, text: string): Promise<void> | void
  /** Publish the alert as a runtime event. */
  emit?(alert: IngressAlert): void
}

export function formatIngressAlert(a: IngressAlert): string {
  const rate = a.failureRate === undefined ? "" : ` (failure rate ${Math.round(a.failureRate * 100)}%)`
  return `[${a.kind}] ${a.feedKey}: ${a.reason}${rate}${a.reminder ? " — still ongoing" : ""}`
}

/** Build the `onAlert` handler for a configured route. Never throws: an alert
 *  that cannot be delivered must not break the supervision loop. */
export function createIngressAlertRouter(deps: IngressAlertRouterDeps): (alert: IngressAlert) => void {
  return alert => {
    try {
      deps.emit?.(alert)
      if (deps.route.kind === "session") {
        void Promise.resolve(deps.sendToSession(deps.route.sessionId, formatIngressAlert(alert))).catch(() => {})
      }
    } catch {
      // swallowed on purpose
    }
  }
}

// ── Supervisor ───────────────────────────────────────────────────────────

const MIN_MS = 60_000
const HOUR_MS = 3_600_000

export interface DeliverySupervisorOptions {
  feeds: FeedRegistry
  /** The adapter capabilities for a feed (`undefined` = none known). */
  adapter(feed: FeedRecord): SourceFeedCapabilities | undefined | Promise<SourceFeedCapabilities | undefined>
  journal: IngressJournalView
  /** Last time a verified request reached this feed (silence detector). */
  lastIngressAt?(feed: FeedRecord): number | undefined
  onAlert(alert: IngressAlert): void
  nowMs?: () => number
  /** Check period of a `healthy` feed. Default 5 min. */
  healthyIntervalMs?: number
  /** Check period of a `suspect`/`degraded`/`recovering` feed. Default 1 min. */
  troubledIntervalMs?: number
  /** Redeliveries per check. Default 20. */
  maxRedeliveriesPerCheck?: number
  /** Redeliveries per hook per hour. Default 100. */
  maxRedeliveriesPerHour?: number
  /** Redelivery attempts per delivery before it is given up. Default 3. */
  maxAttemptsPerDelivery?: number
  /** Listing pages per check (safety bound). Default 10. */
  maxPages?: number
  /** Look-back of the very first check. Default 1 h. */
  initialLookbackMs?: number
  /** Overlap with the previous check. Default 60 s. */
  marginMs?: number
  /** Daemon-internal failures per hour above which one alert is raised. Default 3. */
  internalErrorThreshold?: number
  /** Quiet period without any delivery before `ping()` is used. Default 2 min. */
  pingQuietMs?: number
  /** While this returns true for a feed the check is skipped (and `lastCheckAt`
   *  is not advanced): redelivering into an address known to be down would only
   *  burn the attempt budget. The catch-up after the outage covers the window. */
  hold?(feed: FeedRecord): boolean
  log?: (line: string) => void
}

export interface CheckOptions {
  /** Look back to at least this time (ms epoch), whatever `lastCheckAt` says.
   *  Still clamped to the source's retention. */
  sinceMs?: number
}

export interface FailureRate {
  /** Deliveries considered. */
  sample: number
  /** Share whose first attempt failed (before redelivery). */
  before: number
  /** Share still not received (after redelivery). */
  after: number
}

export interface FeedSupervisionStatus {
  state: FeedState
  stateSince: string
  lastCheckAt?: string
  last20: FailureRate
  lastHour: FailureRate
  redeliveredLastHour: number
  internalErrorsLastHour: number
  /** Deliveries given up after the attempt bound, still not received. */
  unrecovered: number
}

/** One feed as `daemon_health` and `sentinel_list` show it. */
export interface FeedHealthView {
  feedKey: string
  state: FeedState
  stateSince: string
  lastCheckAt?: string
  supervision?: FeedSupervisionStatus
}

export interface CheckResult {
  feedKey: string
  /** `skipped` for `poll-only` or an unknown feed, `error` when the source could not be listed. */
  outcome: "checked" | "skipped" | "held" | "error"
  state?: FeedState
  anomalous?: boolean
  listed?: number
  pages?: number
  redelivered?: number
  pinged?: boolean
  error?: string
}

export interface DeliverySupervisor {
  /** Run one check of one feed now. */
  check(feedKey: string, options?: CheckOptions): Promise<CheckResult>
  /** Check every feed that is due. */
  tick(): Promise<CheckResult[]>
  /** Move a feed to `degraded` at once (ownership or tunnel lost for certain). */
  degradeNow(feedKey: string, reason: string, kind?: "ingress.degraded" | "ingress.ownership_lost"): void
  status(feedKey: string): FeedSupervisionStatus | undefined
  start(periodMs?: number): void
  stop(): void
  /** True while the periodic check is scheduled. */
  isRunning(): boolean
}

type Verdict = "good" | "internal" | "routing"

interface Group {
  id: string
  ref: string
  firstAtMs: number
  latestAtMs: number
  firstFailed: boolean
  verdict: Verdict
}

interface Pending {
  ref: string
  /** Redeliveries the source accepted. */
  attempts: number
  /** Redeliveries the source refused (counted apart: they cost no budget). */
  refused: number
  /** First attempt time of the delivery (keeps it inside the listing window). */
  at: number
  /** Last time this entry was touched, for expiry. */
  touched: number
}

interface Mem {
  bad: number
  clean: number
  alerted: boolean
  lastAlertAt: number
  lastInternalAlertAt: number
  redeliveries: number[]
  internal: number[]
  internalSeen: Set<string>
  pending: Map<string, Pending>
  /** Deliveries given up, id → time. Expires after an hour. */
  given: Map<string, number>
  /** First time this feed was watched, stable across state changes (silence anchor). */
  watchedSince: number
  last20: FailureRate
  lastHour: FailureRate
}

const EMPTY_RATE: FailureRate = { sample: 0, before: 0, after: 0 }

const is2xx = (s: number): boolean => s >= 200 && s < 300

export function createDeliverySupervisor(opts: DeliverySupervisorOptions): DeliverySupervisor {
  const nowMs = opts.nowMs ?? Date.now
  const healthyEvery = opts.healthyIntervalMs ?? 5 * MIN_MS
  const troubledEvery = opts.troubledIntervalMs ?? MIN_MS
  const perCheck = opts.maxRedeliveriesPerCheck ?? 20
  const perHour = opts.maxRedeliveriesPerHour ?? 100
  const maxAttempts = opts.maxAttemptsPerDelivery ?? 3
  const maxPages = opts.maxPages ?? 10
  const lookback = opts.initialLookbackMs ?? HOUR_MS
  const margin = opts.marginMs ?? MIN_MS
  const internalThreshold = opts.internalErrorThreshold ?? 3
  const pingQuiet = opts.pingQuietMs ?? 2 * MIN_MS
  const log = opts.log ?? (() => {})
  const mems = new Map<string, Mem>()
  let timer: ReturnType<typeof setInterval> | undefined

  const memOf = (key: string): Mem => {
    let m = mems.get(key)
    if (!m) {
      m = {
        bad: 0,
        clean: 0,
        alerted: false,
        lastAlertAt: 0,
        lastInternalAlertAt: 0,
        redeliveries: [],
        internal: [],
        internalSeen: new Set(),
        pending: new Map(),
        given: new Map(),
        watchedSince: nowMs(),
        last20: EMPTY_RATE,
        lastHour: EMPTY_RATE,
      }
      mems.set(key, m)
    }
    return m
  }

  const alert = (feed: FeedRecord, kind: IngressAlertKind, state: FeedState, reason: string, extra: Partial<IngressAlert> = {}): void => {
    const m = memOf(feed.key)
    m.lastAlertAt = nowMs()
    try {
      opts.onAlert({ kind, feedKey: feed.key, at: new Date(nowMs()).toISOString(), state, reason, failureRate: m.last20.after, ...extra })
    } catch (err) {
      log(`[delivery-supervisor] alert handler threw: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const setState = (key: string, state: FeedState, patch: Partial<FeedRecord> = {}): FeedRecord | undefined => {
    const fresh = opts.feeds.get(key)
    if (!fresh) return undefined
    const changed = fresh.state !== state
    const next: FeedRecord = {
      ...fresh,
      ...patch,
      ...(state === "healthy" ? { lastHealthyAt: new Date(nowMs()).toISOString() } : {}),
      state,
      stateSince: changed ? new Date(nowMs()).toISOString() : fresh.stateSince,
    }
    opts.feeds.put(next)
    return next
  }

  /** The state machine. Returns the new state; alerts are raised by the caller. */
  function step(state: FeedState, anomalous: boolean, m: Mem): FeedState {
    const eff: FeedState = state === "unverified" ? "healthy" : state
    switch (eff) {
      case "healthy":
        if (!anomalous) return "healthy"
        m.bad = 1
        m.clean = 0
        return "suspect"
      case "suspect":
        if (!anomalous) {
          m.bad = 0
          return "healthy"
        }
        m.bad++
        return m.bad >= 2 ? "degraded" : "suspect"
      case "degraded":
        if (anomalous) {
          m.clean = 0
          return "degraded"
        }
        m.clean++
        return m.clean >= 2 ? "recovering" : "degraded"
      case "recovering":
        if (anomalous) {
          m.clean = 0
          return "degraded"
        }
        return "healthy"
      default:
        return state
    }
  }

  /** Alerts for a transition `from → to` (hysteresis: one notice per change). */
  function announce(feed: FeedRecord, from: FeedState, to: FeedState, m: Mem, why: string): void {
    const eff = from === "unverified" ? "healthy" : from
    if (to === "degraded" && eff !== "degraded" && eff !== "recovering") {
      m.alerted = true
      alert(feed, "ingress.degraded", to, why)
    } else if (to === "healthy" && eff === "recovering" && m.alerted) {
      m.alerted = false
      m.bad = 0
      m.clean = 0
      alert(feed, "ingress.recovered", to, "deliveries are flowing again")
    } else if (to === "degraded" && m.alerted && nowMs() - m.lastAlertAt >= HOUR_MS) {
      alert(feed, "ingress.degraded", to, why, { reminder: true })
    }
    if (to === "healthy") {
      m.bad = 0
      m.clean = 0
    }
  }

  function rate(groups: Group[]): FailureRate {
    if (groups.length === 0) return EMPTY_RATE
    return {
      sample: groups.length,
      before: groups.filter(g => g.firstFailed).length / groups.length,
      after: groups.filter(g => g.verdict !== "good").length / groups.length,
    }
  }

  function judge(records: SourceDeliveryRecord[]): Group[] {
    const byId = new Map<string, SourceDeliveryRecord[]>()
    for (const r of records) {
      const list = byId.get(r.id)
      if (list) list.push(r)
      else byId.set(r.id, [r])
    }
    const groups: Group[] = []
    for (const [id, rows] of byId) {
      const times = rows.map(r => Date.parse(r.at))
      const first = rows.reduce((a, b) => (Date.parse(b.at) < Date.parse(a.at) ? b : a))
      const newest = rows.reduce((a, b) => (Date.parse(b.at) > Date.parse(a.at) ? b : a))
      const sourceOk = rows.some(r => is2xx(r.status))
      const cls = opts.journal.classify(id, Math.min(...times))
      let verdict: Verdict
      if (cls.class === "seen" && cls.entry) {
        if (is2xx(cls.entry.status)) verdict = "good"
        else verdict = cls.entry.origin === "daemon" ? "internal" : "routing"
      } else if (cls.class === "unknown") {
        // Older than the journal: trust the source's own status, never call it absent.
        verdict = sourceOk ? "good" : "routing"
      } else {
        // Absent from a journal that covers it: the source may say 2xx, the
        // daemon never saw it (another receiver answered).
        verdict = "routing"
      }
      groups.push({
        id,
        ref: newest.ref ?? newest.id,
        firstAtMs: Math.min(...times),
        latestAtMs: Math.max(...times),
        firstFailed: !is2xx(first.status),
        verdict,
      })
    }
    return groups
  }

  async function listDeliveries(
    caps: SourceFeedCapabilities,
    feedKey: string,
    sinceMs: number,
  ): Promise<{ records: SourceDeliveryRecord[]; pages: number }> {
    const records: SourceDeliveryRecord[] = []
    let cursor: string | undefined
    let pages = 0
    while (pages < maxPages) {
      const page = await caps.deliveryHealth!(feedKey, cursor)
      pages++
      records.push(...page.deliveries)
      const oldest = page.deliveries.reduce((min, r) => Math.min(min, Date.parse(r.at)), Infinity)
      if (!page.nextCursor || page.deliveries.length === 0 || oldest < sinceMs) break
      cursor = page.nextCursor
    }
    return { records, pages }
  }

  async function checkHealth(feed: FeedRecord, caps: SourceFeedCapabilities, options?: CheckOptions): Promise<CheckResult> {
    const m = memOf(feed.key)
    const now = nowMs()
    const last = feed.lastCheckAt ? Date.parse(feed.lastCheckAt) : now - lookback
    // Expire stale bookkeeping like the other one-hour windows.
    for (const [id, p] of m.pending) if (now - p.touched >= HOUR_MS) m.pending.delete(id)
    for (const [id, at] of m.given) if (now - at >= HOUR_MS) m.given.delete(id)
    let since = last - margin
    for (const p of m.pending.values()) since = Math.min(since, p.at - margin)
    if (options?.sinceMs !== undefined) since = Math.min(since, options.sinceMs)
    if (caps.retentionMs !== undefined) since = Math.max(since, now - caps.retentionMs)

    let listed: { records: SourceDeliveryRecord[]; pages: number }
    try {
      listed = await listDeliveries(caps, feed.key, since)
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err)
      log(`[delivery-supervisor] ${feed.key}: delivery listing failed: ${error}`)
      return { feedKey: feed.key, outcome: "error", error }
    }

    const groups = judge(listed.records)
      .filter(g => g.latestAtMs >= since)
      .sort((a, b) => a.firstAtMs - b.firstAtMs)

    // Rates, before and after redelivery, on what is visible now.
    const newestFirst = [...groups].sort((a, b) => b.firstAtMs - a.firstAtMs)
    m.last20 = rate(newestFirst.slice(0, 20))
    m.lastHour = rate(newestFirst.filter(g => g.firstAtMs >= now - HOUR_MS))

    const bad = groups.filter(g => g.verdict !== "good")
    const routing = bad.filter(g => g.verdict === "routing" && !m.given.has(g.id))
    const internal = bad.filter(g => g.verdict === "internal")

    // Verified redeliveries drop out of the pending set.
    for (const g of groups) if (g.verdict === "good") m.pending.delete(g.id)

    // Daemon-internal failures: redelivered and counted, alert on their own threshold.
    m.internal = m.internal.filter(t => now - t < HOUR_MS)
    for (const g of internal) {
      if (!m.internalSeen.has(g.id)) {
        m.internalSeen.add(g.id)
        m.internal.push(now)
      }
    }
    if (m.internalSeen.size > 5000) m.internalSeen.clear()
    if (m.internal.length > internalThreshold && now - m.lastInternalAlertAt >= HOUR_MS) {
      m.lastInternalAlertAt = now
      alert(feed, "ingress.internal_errors", feed.state, `${m.internal.length} daemon-internal delivery failures in the last hour`)
    }

    // Redelivery: oldest first, bounded per check and per hour.
    m.redeliveries = m.redeliveries.filter(t => now - t < HOUR_MS)
    const budget = Math.max(0, Math.min(perCheck, perHour - m.redeliveries.length))
    const wanted: Group[] = []
    for (const g of bad) {
      const p = m.pending.get(g.id)
      if ((p?.attempts ?? 0) >= maxAttempts || (p?.refused ?? 0) >= maxAttempts) {
        m.given.set(g.id, now)
        m.pending.delete(g.id)
        continue
      }
      wanted.push(g)
    }
    // Fewest attempts first, then oldest: a delivery that keeps failing does not starve the rest.
    wanted.sort((a, b) => (m.pending.get(a.id)?.attempts ?? 0) - (m.pending.get(b.id)?.attempts ?? 0) || a.firstAtMs - b.firstAtMs)
    const batch = caps.redeliver ? wanted.slice(0, budget) : []
    let redelivered = 0
    if (batch.length > 0) {
      let failed: Set<string> | undefined
      try {
        const res = await caps.redeliver!(feed.key, batch.map(g => g.ref))
        failed = new Set(res?.failed ?? [])
      } catch (err) {
        // The whole call failed: nothing was accepted, nothing is charged.
        log(`[delivery-supervisor] ${feed.key}: redelivery failed: ${err instanceof Error ? err.message : String(err)}`)
      }
      for (const g of batch) {
        const p = m.pending.get(g.id)
        const refused = failed === undefined || failed.has(g.ref)
        if (!refused) {
          redelivered++
          m.redeliveries.push(now)
        }
        m.pending.set(g.id, {
          ref: g.ref,
          attempts: (p?.attempts ?? 0) + (refused ? 0 : 1),
          refused: (p?.refused ?? 0) + (refused ? 1 : 0),
          at: g.firstAtMs,
          touched: now,
        })
      }
    }

    // A check is anomalous while a routing-class failure is outstanding;
    // a daemon-internal one alone never is.
    const anomalous = routing.length > 0
    const before = feed.state
    const after = step(before, anomalous, m)
    const why = `${routing.length} delivery(ies) failed or never reached the daemon`
    const saved = setState(feed.key, after, { lastCheckAt: new Date(now).toISOString() })
    if (saved) announce(saved, before, after, m, why)
    else announce(feed, before, after, m, why)

    let pinged = false
    if (after === "suspect" && caps.ping && !groups.some(g => now - g.latestAtMs < pingQuiet)) {
      try {
        await caps.ping(feed.key)
        pinged = true
      } catch (err) {
        log(`[delivery-supervisor] ${feed.key}: ping failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    return { feedKey: feed.key, outcome: "checked", state: after, anomalous, listed: listed.records.length, pages: listed.pages, redelivered, pinged }
  }

  async function checkSilence(feed: FeedRecord, caps: SourceFeedCapabilities | undefined): Promise<CheckResult> {
    const m = memOf(feed.key)
    const now = nowMs()
    const cadence = caps?.expectedCadenceMs
    if (!cadence) {
      // No health to read and no rhythm declared: the push is used, never proven.
      if (feed.state !== "unverified") setState(feed.key, "unverified", { lastCheckAt: new Date(now).toISOString() })
      return { feedKey: feed.key, outcome: "checked", state: "unverified", anomalous: false }
    }
    const lastIn = opts.lastIngressAt?.(feed) ?? m.watchedSince
    const anomalous = now - lastIn > cadence
    const before = feed.state
    const after = step(before, anomalous, m)
    const saved = setState(feed.key, after, { lastCheckAt: new Date(now).toISOString() })
    announce(saved ?? feed, before, after, m, `no verified request for ${Math.round((now - lastIn) / MIN_MS)} min (expected every ${Math.round(cadence / MIN_MS)} min)`)
    let pinged = false
    if (anomalous && after !== "healthy" && caps?.ping) {
      try {
        await caps.ping(feed.key)
        pinged = true
      } catch (err) {
        log(`[delivery-supervisor] ${feed.key}: ping failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    return { feedKey: feed.key, outcome: "checked", state: after, anomalous, pinged }
  }

  async function check(feedKey: string, options?: CheckOptions): Promise<CheckResult> {
    return opts.feeds.withLock(feedKey, async () => {
      const feed = opts.feeds.get(feedKey)
      if (!feed || feed.state === "poll-only") return { feedKey, outcome: "skipped" as const }
      if (opts.hold?.(feed)) return { feedKey, outcome: "held" as const }
      const caps = await opts.adapter(feed)
      return caps?.deliveryHealth ? checkHealth(feed, caps, options) : checkSilence(feed, caps)
    })
  }

  const dueIn = (feed: FeedRecord): number => (feed.state === "healthy" || feed.state === "unverified" ? healthyEvery : troubledEvery)

  async function tick(): Promise<CheckResult[]> {
    const now = nowMs()
    const due = opts.feeds
      .list()
      .filter(f => f.state !== "poll-only" && f.subscribers.length > 0)
      .filter(f => !f.lastCheckAt || now - Date.parse(f.lastCheckAt) >= dueIn(f) - 1000)
    const out: CheckResult[] = []
    for (const f of due) out.push(await check(f.key))
    return out
  }

  return {
    check,
    tick,
    degradeNow(feedKey, reason, kind = "ingress.degraded") {
      const feed = opts.feeds.get(feedKey)
      if (!feed || feed.state === "poll-only") return
      const m = memOf(feedKey)
      const wasDegraded = feed.state === "degraded"
      m.bad = 2
      m.clean = 0
      const saved = setState(feedKey, "degraded")
      if (!wasDegraded && saved) {
        m.alerted = true
        alert(saved, kind, "degraded", reason)
      }
    },
    status(feedKey) {
      const feed = opts.feeds.get(feedKey)
      if (!feed) return undefined
      const m = memOf(feedKey)
      const now = nowMs()
      return {
        state: feed.state,
        stateSince: feed.stateSince,
        ...(feed.lastCheckAt ? { lastCheckAt: feed.lastCheckAt } : {}),
        last20: m.last20,
        lastHour: m.lastHour,
        redeliveredLastHour: m.redeliveries.filter(t => now - t < HOUR_MS).length,
        internalErrorsLastHour: m.internal.filter(t => now - t < HOUR_MS).length,
        unrecovered: [...m.given.values()].filter(at => now - at < HOUR_MS).length,
      }
    },
    start(periodMs = MIN_MS) {
      if (timer) return
      timer = setInterval(() => {
        void tick().catch(err => log(`[delivery-supervisor] tick failed: ${err instanceof Error ? err.message : String(err)}`))
      }, periodMs)
      timer.unref?.()
    },
    isRunning: () => timer !== undefined,
    stop() {
      if (timer) clearInterval(timer)
      timer = undefined
    },
  }
}
