/**
 * View of the GitHub repo hooks the `webhook` sentinel provider owns — one
 * record per repo, shared (refcounted) by every sentinel watching that repo.
 * Since feeds, the state lives in the feed registry (`sentinel-feeds.ts`, the
 * `github:owner/repo` feed's subscription); this module keeps the narrow
 * record-shaped API the provider was written against, so the provider does not
 * change. The legacy `sentinel-webhooks.json` is migrated into the registry on
 * first load without losing a route key or a secret.
 *
 * This lives OUTSIDE `SentinelHandle`/`sentinels.json` on purpose: the HMAC
 * secret must not ride a handle (handles are echoed around the runtime), and
 * `resolveSentinelProvider` builds a fresh provider per call, so the shared
 * refcount can't live in provider memory. Hence a module-level singleton
 * store per file path, file mode 0600, secret never logged or returned by any
 * tool.
 *
 * Refcount = the `holders` set of opaque per-sentinel ids (the provider mints
 * one at `create`). A set rather than a counter makes `cancel` idempotent — the
 * runtime cancels on expiry and `sentinel_unwatch` cancels again.
 */

import { join, resolve } from "node:path"
import { homedir } from "node:os"
import {
  createFeedRegistry,
  getSharedFeedRegistry,
  githubFeedKey,
  type FeedRecord,
  type FeedRegistry,
} from "../sentinel-feeds.js"

export interface WebhookHookRecord {
  /** Random route key — the `<hookKey>` in `/inbound/sentinel-<hookKey>`. */
  key: string
  /** `owner/repo`. */
  repo: string
  /** GitHub hook id. */
  hookId: number
  /** HMAC secret GitHub signs deliveries with. Never logged. */
  secret: string
  /** Public origin the GitHub hook currently points at. */
  origin: string
  /** Sentinel holder ids sharing this hook. */
  holders: string[]
  createdAt: string
}

export interface WebhookHookStore {
  getByRepo(repo: string): WebhookHookRecord | undefined
  getByKey(key: string): WebhookHookRecord | undefined
  put(record: WebhookHookRecord): void
  remove(repo: string): void
  list(): WebhookHookRecord[]
  /** Serialize async read-modify-write sequences per repo (gh calls sit in
   *  the middle, so a bare sync map isn't enough). */
  withRepoLock<T>(repo: string, fn: () => Promise<T>): Promise<T>
  /** The feed registry this view reads and writes. */
  readonly feeds: FeedRegistry
}

export interface WebhookHookStoreOptions {
  /** Feeds file (see `FeedRegistryOptions.filePath`). Default: the shared
   *  `sentinel-feeds.json`, migrating `sentinel-webhooks.json`. */
  filePath?: string
  /** Default: true when `filePath` is given or defaulted, false for
   *  `persist:false` (tests). */
  persist?: boolean
  /** Share an existing registry instead of opening one. */
  feeds?: FeedRegistry
}

function agentprotoHome(): string {
  return process.env.AGENTPROTO_HOME ?? join(homedir(), ".agentproto")
}

/** The pre-feeds registry file, kept as the migration source. */
export const WEBHOOK_HOOKS_FILE_PATH = (): string => resolve(agentprotoHome(), "sentinel-webhooks.json")

function toRecord(feed: FeedRecord): WebhookHookRecord | undefined {
  const sub = feed.subscription
  if (feed.source !== "github" || !sub) return undefined
  return {
    key: sub.routeKey,
    repo: feed.scope,
    hookId: sub.hookId,
    secret: sub.secret,
    origin: sub.origin,
    holders: [...feed.subscribers],
    createdAt: feed.createdAt,
  }
}

export function createWebhookHookStore(opts: WebhookHookStoreOptions = {}): WebhookHookStore {
  const feeds =
    opts.feeds ??
    (opts.persist === false
      ? createFeedRegistry({ persist: false })
      : opts.filePath !== undefined
        ? createFeedRegistry({ filePath: opts.filePath })
        : getSharedFeedRegistry())

  return {
    feeds,
    getByRepo: repo => {
      const feed = feeds.get(githubFeedKey(repo))
      return feed ? toRecord(feed) : undefined
    },
    getByKey(key) {
      const feed = feeds.getByRouteKey(key)
      return feed ? toRecord(feed) : undefined
    },
    put(record) {
      const existing = feeds.get(githubFeedKey(record.repo))
      feeds.put({
        // Health, cursor, ingress owner and the natural-key window belong to the
        // feed and survive a hook rewrite (re-point, re-create).
        state: "unverified",
        stateSince: record.createdAt,
        seenNatural: {},
        ...existing,
        key: githubFeedKey(record.repo),
        source: "github",
        scope: record.repo,
        subscribers: [...record.holders],
        subscription: { routeKey: record.key, hookId: record.hookId, secret: record.secret, origin: record.origin },
        createdAt: existing?.createdAt ?? record.createdAt,
      })
    },
    remove(repo) {
      const feed = feeds.get(githubFeedKey(repo))
      if (!feed) return
      // The dedup window outlives the hook: pollers of the same repo still use it.
      // A feed carrying a snapshot baseline (`pollCursor`) is the shared fallback
      // poller's too: it outlives the hook as well.
      if (Object.keys(feed.seenNatural).length === 0 && !feed.pollCursor) return feeds.remove(feed.key)
      const { subscription: _released, ...rest } = feed
      feeds.put({ ...rest, subscribers: [] })
    },
    list: () => feeds.list().flatMap(f => toRecord(f) ?? []),
    withRepoLock: (repo, fn) => feeds.withLock(githubFeedKey(repo), fn),
  }
}

const shared = new Map<string, WebhookHookStore>()

/** Process-wide store for a file path — fresh providers built per
 *  `resolveSentinelProvider` call all see the same refcount state and lock. */
export function getSharedWebhookHookStore(filePath?: string): WebhookHookStore {
  // The legacy file is a migration source, never the feeds file: an explicit
  // legacy path means the default feeds file (which migrates it).
  if (filePath === WEBHOOK_HOOKS_FILE_PATH()) filePath = undefined
  const cacheKey = filePath ?? ""
  let store = shared.get(cacheKey)
  if (!store) {
    store = createWebhookHookStore(filePath === undefined ? { feeds: getSharedFeedRegistry() } : { feeds: getSharedFeedRegistry(filePath) })
    shared.set(cacheKey, store)
  }
  return store
}
