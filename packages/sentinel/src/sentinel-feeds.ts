/**
 * Persisted feed registry (AIP-60, feeds).
 *
 * A feed is the shared subscription under the sentinels that watch one scope
 * of one source (`github:owner/repo`). It owns the source-side subscription
 * (for GitHub, the repository hook: route key, hook id, HMAC secret, address),
 * a persisted health state, a catch-up cursor, the owner of the push ingress
 * and a dedup window keyed by natural key. Sentinels stay the subscribers
 * (`subscribers`); nothing in their contract changes.
 *
 * File mode 0600 (it holds the hook secret), atomic write, secret never
 * logged. Default file: `~/.agentproto/sentinel-feeds.json`. The registry that
 * used to be `sentinel-webhooks.json` (one record per repository) is migrated
 * on first load, losing neither a route key nor a secret, and the legacy file
 * is left untouched so a rollback still finds it.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"

/** `healthy` and the transitions around it belong to the supervision step;
 *  the registry only persists the state it is given. */
export type FeedState = "healthy" | "suspect" | "degraded" | "recovering" | "poll-only" | "unverified"

/** The source-side subscription of a GitHub feed (the repository hook). */
export interface FeedSubscription {
  /** Random route key: the `<hookKey>` in `/inbound/sentinel-<hookKey>`. */
  routeKey: string
  /** GitHub hook id. */
  hookId: number
  /** HMAC secret the source signs deliveries with. Never logged. */
  secret: string
  /** Public origin the subscription currently points at. */
  origin: string
}

/** One entry of the natural-key window. `subs` lists the sentinels the fact
 *  was already offered to, so a sentinel that never saw it is not starved by
 *  another subscriber's earlier delivery. */
export interface SeenNaturalEntry {
  /** ms epoch the key was first recorded. */
  at: number
  subs: string[]
}

export interface FeedRecord {
  /** `github:owner/repo`. */
  key: string
  /** Source slug (`github`). */
  source: string
  /** Scope inside the source (`owner/repo`). */
  scope: string
  state: FeedState
  /** ISO time `state` last changed. */
  stateSince: string
  /** Sentinel holder ids sharing the feed (refcount; a feed nobody holds is released). */
  subscribers: string[]
  /** Catch-up cursor: how far the source's history has been reconciled. */
  cursor?: string
  /** Snapshot cursor of the shared fallback poller (kept apart from the
   *  catch-up cursor: a catch-up must diff from the pre-outage baseline, not
   *  from the last fallback poll). */
  pollCursor?: string
  /** ISO time of the last health check. */
  lastCheckAt?: string
  /** ISO time the feed was last seen `healthy` (catch-up starts from here after an outage). */
  lastHealthyAt?: string
  /** ISO time a verified request last reached this feed's ingress. */
  lastIngressAt?: string
  /** The last stretch of history the source could not give back (older than its retention). */
  lastGap?: { from: string; to: string; at: string }
  /** Identity of the daemon that owns the push ingress for this feed. */
  ingressOwner?: string
  /** Set while the hook is held by another live ingress (or the address is
   *  shared): why this daemon left the subscription alone. Cleared on repair.
   *  Independent of `state`, which stays with the delivery supervision. */
  ingressConflict?: string
  subscription?: FeedSubscription
  /** Persisted dedup window, natural key → entry. Bounded by count and age. */
  seenNatural: Record<string, SeenNaturalEntry>
  createdAt: string
}

export interface FeedRegistry {
  get(key: string): FeedRecord | undefined
  getByRouteKey(routeKey: string): FeedRecord | undefined
  put(record: FeedRecord): void
  remove(key: string): void
  list(): FeedRecord[]
  /** Serialize async read-modify-write sequences per feed (source API calls
   *  sit in the middle, so a bare sync map is not enough). */
  withLock<T>(key: string, fn: () => Promise<T>): Promise<T>
  /** Get the feed, creating an empty one (no subscription) when a sentinel of a
   *  provider with no hook, such as a poller, is the first to settle a fact. */
  ensure(key: string): FeedRecord
  /** `true` when `naturalKey` was already recorded for `sentinelId` on this
   *  feed and has not aged out. */
  hasNatural(feedKey: string, naturalKey: string, sentinelId: string): boolean
  /** Record that `sentinelIds` were offered the fact `naturalKey`. No-op for an
   *  unknown feed. Expires aged entries and trims to the count bound. */
  markNatural(feedKey: string, naturalKey: string, sentinelIds: readonly string[]): void
}

export interface FeedRegistryOptions {
  /** Feeds file. Default `~/.agentproto/sentinel-feeds.json`. */
  filePath?: string
  /** Legacy per-repository hook file to migrate when the feeds file does not
   *  exist yet. Default: `sentinel-webhooks.json` next to the default feeds
   *  file; none when `filePath` is given explicitly. */
  legacyFilePath?: string
  /** Default: true; false for tests. */
  persist?: boolean
  nowMs?: () => number
  /** Max age of a natural-key entry. Default 7 days. */
  naturalMaxAgeMs?: number
  /** Max natural keys kept per feed. Default 1000. */
  naturalMaxEntries?: number
}

export const FEED_FILE_VERSION = 1
export const DEFAULT_NATURAL_MAX_AGE_MS = 7 * 24 * 3_600_000
export const DEFAULT_NATURAL_MAX_ENTRIES = 1000

function agentprotoHome(): string {
  return process.env.AGENTPROTO_HOME ?? join(homedir(), ".agentproto")
}

export const FEEDS_FILE_PATH = (): string => resolve(agentprotoHome(), "sentinel-feeds.json")
export const LEGACY_HOOKS_FILE_PATH = (): string => resolve(agentprotoHome(), "sentinel-webhooks.json")

export const githubFeedKey = (repo: string): string => `github:${repo}`

/** The shape `sentinel-webhooks.json` had before feeds: repo → hook record. */
interface LegacyHookRecord {
  key: string
  repo: string
  hookId: number
  secret: string
  origin: string
  holders?: string[]
  createdAt?: string
}

function isLegacyRecord(rec: unknown): rec is LegacyHookRecord {
  const r = rec as Partial<LegacyHookRecord> | null
  return !!r && typeof r.key === "string" && typeof r.secret === "string" && typeof r.hookId === "number"
}

/** Convert the legacy file's content. Pure, so a test can run it on a fixture.
 *  A migrated feed starts `unverified`: GitHub's delivery health is not read
 *  yet, so its health cannot be proven. */
export function migrateLegacyHooks(parsed: unknown, nowIso: string): FeedRecord[] {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return []
  const out: FeedRecord[] = []
  for (const [repo, rec] of Object.entries(parsed as Record<string, unknown>)) {
    if (!isLegacyRecord(rec)) continue
    const scope = typeof rec.repo === "string" && rec.repo ? rec.repo : repo
    out.push({
      key: githubFeedKey(scope),
      source: "github",
      scope,
      state: "unverified",
      stateSince: nowIso,
      subscribers: Array.isArray(rec.holders) ? [...rec.holders] : [],
      subscription: { routeKey: rec.key, hookId: rec.hookId, secret: rec.secret, origin: typeof rec.origin === "string" ? rec.origin : "" },
      seenNatural: {},
      createdAt: typeof rec.createdAt === "string" ? rec.createdAt : nowIso,
    })
  }
  return out
}

function readJson(path: string): { ok: true; value: unknown } | { ok: false; missing: boolean; error?: string } {
  try {
    return { ok: true, value: JSON.parse(readFileSync(path, "utf8")) }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    return { ok: false, missing: code === "ENOENT", error: err instanceof Error ? err.message : String(err) }
  }
}

function sanitizeNatural(raw: unknown): Record<string, SeenNaturalEntry> {
  const out: Record<string, SeenNaturalEntry> = {}
  if (!raw || typeof raw !== "object") return out
  for (const [key, entry] of Object.entries(raw as Record<string, Partial<SeenNaturalEntry> | null>)) {
    if (entry && typeof entry.at === "number" && Array.isArray(entry.subs)) {
      out[key] = { at: entry.at, subs: entry.subs.filter((x): x is string => typeof x === "string") }
    }
  }
  return out
}

function sanitizeFeed(raw: unknown): FeedRecord | undefined {
  const r = raw as Partial<FeedRecord> | null
  if (!r || typeof r.key !== "string" || typeof r.source !== "string" || typeof r.scope !== "string") return undefined
  const sub = r.subscription as Partial<FeedSubscription> | undefined
  const subscription =
    sub && typeof sub.routeKey === "string" && typeof sub.secret === "string" && typeof sub.hookId === "number"
      ? { routeKey: sub.routeKey, hookId: sub.hookId, secret: sub.secret, origin: typeof sub.origin === "string" ? sub.origin : "" }
      : undefined
  return {
    key: r.key,
    source: r.source,
    scope: r.scope,
    state: typeof r.state === "string" ? (r.state as FeedState) : "unverified",
    stateSince: typeof r.stateSince === "string" ? r.stateSince : new Date(0).toISOString(),
    subscribers: Array.isArray(r.subscribers) ? r.subscribers.filter((s): s is string => typeof s === "string") : [],
    ...(typeof r.cursor === "string" ? { cursor: r.cursor } : {}),
    ...(typeof r.pollCursor === "string" ? { pollCursor: r.pollCursor } : {}),
    ...(typeof r.lastCheckAt === "string" ? { lastCheckAt: r.lastCheckAt } : {}),
    ...(typeof r.lastHealthyAt === "string" ? { lastHealthyAt: r.lastHealthyAt } : {}),
    ...(typeof r.lastIngressAt === "string" ? { lastIngressAt: r.lastIngressAt } : {}),
    ...(r.lastGap && typeof r.lastGap.from === "string" && typeof r.lastGap.to === "string" && typeof r.lastGap.at === "string"
      ? { lastGap: { from: r.lastGap.from, to: r.lastGap.to, at: r.lastGap.at } }
      : {}),
    ...(typeof r.ingressOwner === "string" ? { ingressOwner: r.ingressOwner } : {}),
    ...(typeof r.ingressConflict === "string" ? { ingressConflict: r.ingressConflict } : {}),
    ...(subscription ? { subscription } : {}),
    seenNatural: sanitizeNatural(r.seenNatural),
    createdAt: typeof r.createdAt === "string" ? r.createdAt : new Date(0).toISOString(),
  }
}

let tmpSeq = 0

export function createFeedRegistry(opts: FeedRegistryOptions = {}): FeedRegistry {
  const persist = opts.persist ?? true
  const filePath = opts.filePath ?? FEEDS_FILE_PATH()
  const legacyPath = opts.legacyFilePath ?? (opts.filePath === undefined ? LEGACY_HOOKS_FILE_PATH() : undefined)
  const nowMs = opts.nowMs ?? Date.now
  const maxAgeMs = opts.naturalMaxAgeMs ?? DEFAULT_NATURAL_MAX_AGE_MS
  const maxEntries = opts.naturalMaxEntries ?? DEFAULT_NATURAL_MAX_ENTRIES
  const feeds = new Map<string, FeedRecord>()
  const locks = new Map<string, Promise<unknown>>()

  const flush = (): void => {
    if (!persist) return
    mkdirSync(dirname(filePath), { recursive: true })
    const tmp = `${filePath}.tmp.${process.pid}.${++tmpSeq}`
    const body = { version: FEED_FILE_VERSION, feeds: [...feeds.values()] }
    writeFileSync(tmp, JSON.stringify(body, null, 2) + "\n", { mode: 0o600 })
    chmodSync(tmp, 0o600)
    renameSync(tmp, filePath)
  }

  if (persist) {
    const current = readJson(filePath)
    if (current.ok) {
      const value = current.value as { version?: unknown; feeds?: unknown }
      if (value && typeof value === "object" && Array.isArray(value.feeds)) {
        for (const raw of value.feeds) {
          const feed = sanitizeFeed(raw)
          if (feed) feeds.set(feed.key, feed)
        }
      } else {
        // The legacy shape written in place at the feeds path.
        for (const feed of migrateLegacyHooks(current.value, new Date(nowMs()).toISOString())) feeds.set(feed.key, feed)
        if (feeds.size > 0) flush()
      }
    } else if (current.missing) {
      if (legacyPath && existsSync(legacyPath)) {
        const legacy = readJson(legacyPath)
        if (legacy.ok) {
          for (const feed of migrateLegacyHooks(legacy.value, new Date(nowMs()).toISOString())) feeds.set(feed.key, feed)
          if (feeds.size > 0) flush()
        } else {
          console.warn(`[sentinel-feeds] unreadable legacy hook store, starting empty: ${legacy.error}`)
        }
      }
    } else {
      console.warn(`[sentinel-feeds] unreadable feed store, starting empty: ${current.error}`)
    }
  }

  function prune(feed: FeedRecord): FeedRecord {
    const now = nowMs()
    const entries = Object.entries(feed.seenNatural).filter(([, e]) => now - e.at <= maxAgeMs)
    const kept = entries.length > maxEntries ? entries.sort((a, b) => b[1].at - a[1].at).slice(0, maxEntries) : entries
    return kept.length === Object.keys(feed.seenNatural).length ? feed : { ...feed, seenNatural: Object.fromEntries(kept) }
  }

  return {
    get: key => feeds.get(key),
    getByRouteKey(routeKey) {
      for (const f of feeds.values()) if (f.subscription?.routeKey === routeKey) return f
      return undefined
    },
    put(record) {
      feeds.set(record.key, prune(record))
      flush()
    },
    remove(key) {
      if (feeds.delete(key)) flush()
    },
    list: () => [...feeds.values()],
    withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
      const prev = locks.get(key) ?? Promise.resolve()
      const run = prev.then(fn, fn)
      const tail = run.catch(() => undefined)
      locks.set(key, tail)
      void tail.then(() => {
        if (locks.get(key) === tail) locks.delete(key)
      })
      return run
    },
    ensure(key) {
      const existing = feeds.get(key)
      if (existing) return existing
      const sep = key.indexOf(":")
      const now = new Date(nowMs()).toISOString()
      const created: FeedRecord = {
        key,
        source: sep > 0 ? key.slice(0, sep) : key,
        scope: sep > 0 ? key.slice(sep + 1) : "",
        state: "unverified",
        stateSince: now,
        subscribers: [],
        seenNatural: {},
        createdAt: now,
      }
      feeds.set(key, created)
      flush()
      return created
    },
    hasNatural(feedKey, naturalKey, sentinelId) {
      const entry = feeds.get(feedKey)?.seenNatural[naturalKey]
      return !!entry && nowMs() - entry.at <= maxAgeMs && entry.subs.includes(sentinelId)
    },
    markNatural(feedKey, naturalKey, sentinelIds) {
      const feed = feeds.get(feedKey)
      if (!feed || sentinelIds.length === 0) return
      const existing = feed.seenNatural[naturalKey]
      const live = existing && nowMs() - existing.at <= maxAgeMs ? existing : undefined
      const subs = [...new Set([...(live?.subs ?? []), ...sentinelIds])]
      const next: FeedRecord = {
        ...feed,
        seenNatural: { ...feed.seenNatural, [naturalKey]: { at: live?.at ?? nowMs(), subs } },
      }
      feeds.set(feedKey, prune(next))
      flush()
    },
  }
}

const shared = new Map<string, FeedRegistry>()

/** Process-wide registry for a file path: providers built per
 *  `resolveSentinelProvider` call and the runtime all see the same state. */
export function getSharedFeedRegistry(filePath: string = FEEDS_FILE_PATH()): FeedRegistry {
  let registry = shared.get(filePath)
  if (!registry) {
    // The default path keeps migrating the default legacy file; a custom path
    // only reads what is already at it.
    registry = createFeedRegistry({ filePath, ...(filePath === FEEDS_FILE_PATH() ? { legacyFilePath: LEGACY_HOOKS_FILE_PATH() } : {}) })
    shared.set(filePath, registry)
  }
  return registry
}
