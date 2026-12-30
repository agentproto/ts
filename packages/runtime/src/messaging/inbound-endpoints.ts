/**
 * InboundEndpointStore — persists per-slug inbound provider endpoints.
 *
 * Definition and authorization changes are saved immediately. Delivery metadata
 * is saved on a debounce and flushed on shutdown.
 *
 * Deduplication (`markSeen`) is a bounded FIFO per slug (cap 500 ids) with a
 * global cap (~5000), persisted to `<file>.seen.jsonl` so a daemon restart
 * does not re-accept a redelivered id.
 */

import { agentprotoHome } from "../agentproto-home.js"
import { join, resolve, dirname } from "node:path"
import { readFileSync, mkdirSync, writeFileSync, appendFileSync, renameSync, chmodSync } from "node:fs"
import type { InboundProvider } from "./inbound-adapters.js"
import type { InboundRouteMode } from "./inbound-router.js"
import { writeFileDurableSync } from "../durable-file.js"
import { loadApprovalWebhookCompatibility } from "./approval-webhook-compat.js"
import { entryDefinitionChanged, hasOwnerEntryProof, isApprovalEntry, judgeEntryRemoval, judgeEntryWrite } from "../operator-proof/telegram-entry.js"

// ── Types ─────────────────────────────────────────────────────────────

export interface InboundEndpoint {
  /** Path segment: POST /inbound/<slug>. */
  slug: string
  provider: InboundProvider
  /** Binding alias — MUST match what transmit_message wrote. */
  alias: string
  /** Force binding source; default = provider channel. */
  source?: string
  /** When set, signature auth is REQUIRED. */
  secret?: string
  /**
   * Explicit opt-out of signature verification. Only honoured for requests
   * that do not arrive through the public entry (loopback only); a public
   * request to an unsigned endpoint is refused.
   */
  insecure?: boolean
  mode: InboundRouteMode
  enabled: boolean
  createdTs: number
  lastSeenTs?: number
  /** Set with the owner's proof: the approval bridge reads only such a `telegram` entry. */
  ownerProof?: true
  carriedOverApproval?: true
  approvalWriteVersion?: 1
}

export interface InboundEndpointUpsert {
  slug: string
  provider: InboundProvider
  alias: string
  source?: string
  secret?: string
  insecure?: boolean
  mode?: InboundRouteMode
  enabled?: boolean
  createdTs?: number
  lastSeenTs?: number
}

export interface InboundEndpointStore {
  get(slug: string): InboundEndpoint | undefined
  upsert(e: InboundEndpointUpsert): InboundEndpoint
  updateLastSeen(slug: string, lastSeenTs: number): void
  remove(slug: string): boolean
  list(): InboundEndpoint[]
  /** true = first time we've seen this provider message id on this slug. */
  markSeen(slug: string, providerMessageId: string): boolean
  /** Synchronous flush for shutdown paths. */
  flushSync(): void
}

/** Dialects whose requests are signed (every provider except `native`). */
export function providerRequiresSignature(provider: InboundProvider): boolean {
  return provider !== "native"
}

/** An endpoint of a signed dialect with neither a secret nor `insecure`. */
export function isUnsignedLegacyEndpoint(e: InboundEndpoint): boolean {
  return providerRequiresSignature(e.provider) && !e.secret && !e.insecure
}

// ── Constants ─────────────────────────────────────────────────────────

export const ENDPOINTS_FILE_PATH = (): string =>
  resolve(agentprotoHome(), "inbound-endpoints.json")

const PERSIST_DEBOUNCE_MS = 1_500

/** Per-slug cap for the in-memory seen-id FIFO. */
const SEEN_PER_SLUG_CAP = 500
/** Global cap across all slugs; keeps total memory bounded. */
const SEEN_GLOBAL_CAP = 5_000

// ── Factory ───────────────────────────────────────────────────────────

export interface InboundEndpointStoreOptions {
  /** Override persist path. Default ~/.agentproto/inbound-endpoints.json. */
  filePath?: string
  /** Injectable clock for tests. */
  nowMs?: () => number
  /** Debounce interval for disk persistence. */
  debounceMs?: number
  /** Disable disk persistence (unit tests). Default false. */
  persist?: boolean
}

export function createInboundEndpointStore(
  opts?: InboundEndpointStoreOptions,
): InboundEndpointStore {
  const filePath = opts?.filePath ?? ENDPOINTS_FILE_PATH()
  const nowMs = opts?.nowMs ?? Date.now
  const debounceMs = opts?.debounceMs ?? PERSIST_DEBOUNCE_MS
  const persist = opts?.persist ?? opts?.filePath !== undefined

  let loadFailed = false
  let authorizationPending = false
  let persistTimer: ReturnType<typeof setTimeout> | null = null
  const skippedEntries = new Map<string, unknown>()
  let pendingWithdrawals = new Set<string>()

  // ── Load-on-construct ────────────────────────────────────────────────

  const load = (): Map<string, InboundEndpoint> => {
    const out = new Map<string, InboundEndpoint>()
    // Reading was previously unconditional -- a store constructed with
    // persist:false (every test, plus any gateway built with opts.persist
    // false) still read the developer's REAL ~/.agentproto/inbound-
    // endpoints.json at construction, since no filePath override is passed
    // here. Once a real endpoint exists on disk, that leaks into test
    // state (confirmed live: "lists endpoints" started failing the moment
    // a real telegram-agentproto endpoint existed on this box).
    if (!persist) return out
    let raw: string
    try {
      raw = readFileSync(filePath, "utf8")
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        loadFailed = true
        console.warn(
          `[inbound-endpoints] read failed, starting empty: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
      return out
    }

    try {
      const parsed = JSON.parse(raw) as Record<string, InboundEndpoint>
      for (const [key, endpoint] of Object.entries(parsed)) {
        if (!endpoint || typeof endpoint !== "object" || Array.isArray(endpoint)) {
          skippedEntries.set(key, endpoint)
          continue
        }
        out.set(key, typeof endpoint.slug === "string" ? endpoint : { ...endpoint, slug: key })
      }
      if (skippedEntries.size) console.warn("[inbound-endpoints] skipped invalid entries")
    } catch {
      loadFailed = true
      console.warn("[inbound-endpoints] corrupt file, starting empty")
    }
    return out
  }

  const endpoints = load()
  const configPath = join(dirname(filePath), "config.json")
  const compatibility = persist && !loadFailed
    ? loadApprovalWebhookCompatibility(`${filePath}.approval-migration`, configPath, endpoints)
    : undefined

  // Bounded FIFO of provider message ids per slug.
  const seen = new Map<string, string[]>()
  let totalSeen = 0

  // Persisted alongside the endpoints (append-only JSONL, 0600) so a restart
  // does not re-accept a redelivered id. Compacted on load to the FIFO caps.
  const seenPath = `${filePath}.seen.jsonl`
  const loadSeen = (): void => {
    if (!persist) return
    let raw: string
    try {
      raw = readFileSync(seenPath, "utf8")
    } catch {
      return
    }
    for (const line of raw.split("\n")) {
      if (!line) continue
      try {
        const [slug, id] = JSON.parse(line) as [string, string]
        if (typeof slug === "string" && typeof id === "string") addSeen(slug, id)
      } catch {
        // torn line
      }
    }
    writeSeenFile()
  }
  let appendsSinceCompact = 0
  // tmp + rename: a crash mid-write cannot truncate the persisted ids.
  const writeSeenFile = (): void => {
    if (!persist) return
    try {
      const lines: string[] = []
      for (const [slug, bucket] of seen) for (const id of bucket) lines.push(JSON.stringify([slug, id]))
      mkdirSync(dirname(filePath), { recursive: true })
      const tmp = `${seenPath}.tmp`
      writeFileSync(tmp, lines.length ? lines.join("\n") + "\n" : "", { mode: 0o600 })
      renameSync(tmp, seenPath)
      chmodSync(seenPath, 0o600)
      appendsSinceCompact = 0
    } catch {
      // best-effort
    }
  }
  const addSeen = (slug: string, providerMessageId: string): boolean => {
    const bucket = seen.get(slug) ?? []
    if (bucket.includes(providerMessageId)) return false
    bucket.push(providerMessageId)
    if (bucket.length > SEEN_PER_SLUG_CAP) {
      bucket.shift()
      totalSeen--
    }
    seen.set(slug, bucket)
    totalSeen++
    if (totalSeen > SEEN_GLOBAL_CAP) {
      for (const [, otherBucket] of seen) {
        if (otherBucket.length > 0) {
          otherBucket.shift()
          totalSeen--
        }
        if (totalSeen <= SEEN_GLOBAL_CAP) break
      }
    }
    return true
  }
  loadSeen()

  // ── Persistence (mirrors transmitter-bindings.ts) ───────────────────

  const snapshot = (): Record<string, unknown> => Object.fromEntries([...skippedEntries, ...endpoints])

  const flushSync = (): boolean => {
    if (!persist) {
      authorizationPending = false
      return true
    }
    if (compatibility?.flush() === false) return false
    try {
      writeFileDurableSync(filePath, JSON.stringify(snapshot(), null, 2) + "\n")
    } catch {
      console.warn("[inbound-endpoints] could not save entries")
      return false
    }
    if (persistTimer) clearTimeout(persistTimer)
    persistTimer = null
    authorizationPending = false
    compatibility?.finish()
    // Keep approval records until the entry deletion or replacement is durable.
    if (pendingWithdrawals.size) {
      for (const slug of pendingWithdrawals) compatibility?.update(slug)
      pendingWithdrawals.clear()
      compatibility?.flush()
    }
    return true
  }

  const schedulePersist = (): void => {
    if (!persist) return
    if (persistTimer) clearTimeout(persistTimer)
    persistTimer = setTimeout(() => {
      persistTimer = null
      flushSync()
    }, debounceMs)
  }

  const checkpoint = (): (() => void) => {
    const savedEndpoints = new Map(endpoints)
    const savedWithdrawals = new Set(pendingWithdrawals)
    const savedAuthorizationPending = authorizationPending
    const restoreCompatibility = compatibility?.checkpoint()
    return () => {
      restoreCompatibility?.()
      endpoints.clear()
      for (const [slug, entry] of savedEndpoints) endpoints.set(slug, entry)
      pendingWithdrawals = savedWithdrawals
      authorizationPending = savedAuthorizationPending
    }
  }

  const prepareWrite = (mustSave: boolean): (() => void) | undefined => {
    const restore = mustSave ? checkpoint() : undefined
    if (!authorizationPending) return restore
    if (flushSync()) return mustSave ? checkpoint() : undefined
    if (restore) {
      restore()
      throw new Error("could not finish saving the previous endpoint change")
    }
  }

  // ── Public interface ────────────────────────────────────────────────

  return {
    get(slug: string): InboundEndpoint | undefined {
      return endpoints.get(slug)
    },

    upsert(e: InboundEndpointUpsert): InboundEndpoint {
      if (
        providerRequiresSignature(e.provider) &&
        !e.secret &&
        !e.insecure &&
        !endpoints.has(e.slug)
      ) {
        throw new Error(
          `inbound endpoint "${e.slug}": a ${e.provider} endpoint requires a secret ` +
            "(or an explicit insecure: true, never accepted on the public entry)",
        )
      }
      const previous = endpoints.get(e.slug)
      const ownerProof = judgeEntryWrite(previous, e, configPath)
      const changed = !previous || entryDefinitionChanged(previous, e)
      const authorizationChanged = changed || ownerProof !== (previous?.ownerProof === true)
      const createdTs = e.createdTs ?? nowMs()
      const endpoint: InboundEndpoint = {
        slug: e.slug,
        provider: e.provider,
        alias: e.alias,
        source: e.source,
        secret: e.secret,
        ...(e.insecure ? { insecure: true } : {}),
        mode: e.mode ?? "route-or-spawn",
        enabled: e.enabled ?? true,
        createdTs,
        lastSeenTs: e.lastSeenTs,
        ...(ownerProof ? { ownerProof } : {}),
        ...(!authorizationChanged && previous?.carriedOverApproval ? { carriedOverApproval: true } : {}),
        ...(e.provider === "telegram" && (changed || previous?.approvalWriteVersion === 1)
          ? { approvalWriteVersion: 1 } : {}),
      }
      if (authorizationChanged) {
        const owner = hasOwnerEntryProof()
        const mustSave = owner && (isApprovalEntry(previous, configPath) || isApprovalEntry(endpoint, configPath))
        const restore = prepareWrite(mustSave)
        const withdrawAfterSave = owner && previous !== undefined &&
          (!ownerProof || endpoint.provider !== "telegram" || !endpoint.secret)
        if (!withdrawAfterSave && compatibility?.update(e.slug, endpoint) === false) {
          if (restore) {
            restore()
            throw new Error("could not preserve approval webhook state")
          }
          delete endpoint.ownerProof
        }
        pendingWithdrawals.delete(e.slug)
        endpoints.set(e.slug, endpoint)
        if (withdrawAfterSave) {
          if (persist) pendingWithdrawals.add(e.slug)
        } else if (endpoint.ownerProof && endpoint.provider === "telegram" && endpoint.secret) {
          authorizationPending = true
        }
        if (!flushSync()) {
          if (restore) {
            restore()
            throw new Error("could not save endpoint change")
          }
          schedulePersist()
        }
        skippedEntries.delete(e.slug)
      } else {
        endpoints.set(e.slug, endpoint)
        compatibility?.flush()
        schedulePersist()
      }
      return endpoints.get(e.slug) ?? endpoint
    },

    updateLastSeen(slug: string, lastSeenTs: number): void {
      const entry = endpoints.get(slug)
      if (!entry) return
      endpoints.set(slug, { ...entry, lastSeenTs })
      schedulePersist()
    },

    remove(slug: string): boolean {
      const entry = endpoints.get(slug)
      judgeEntryRemoval(entry, configPath)
      if (entry) {
        const mustSave = hasOwnerEntryProof() && isApprovalEntry(entry, configPath)
        const restore = prepareWrite(mustSave)
        endpoints.delete(slug)
        if (persist) pendingWithdrawals.add(slug)
        if (!flushSync()) {
          if (restore) {
            restore()
            throw new Error("could not save endpoint removal")
          }
          schedulePersist()
        }
      }
      // Always forget the slug's seen ids, on disk too, so a re-created slug
      // does not inherit stale duplicates after a restart.
      if (seen.has(slug)) {
        totalSeen -= seen.get(slug)?.length ?? 0
        seen.delete(slug)
        writeSeenFile()
      }
      return entry !== undefined
    },

    list(): InboundEndpoint[] {
      return Array.from(endpoints.values())
    },

    markSeen(slug: string, providerMessageId: string): boolean {
      if (!addSeen(slug, providerMessageId)) return false
      if (persist) {
        try {
          mkdirSync(dirname(filePath), { recursive: true })
          appendFileSync(seenPath, JSON.stringify([slug, providerMessageId]) + "\n", { mode: 0o600 })
          // Keep the file bounded like the in-memory FIFO.
          if (++appendsSinceCompact >= SEEN_GLOBAL_CAP) writeSeenFile()
        } catch (err) {
          console.warn(
            `[inbound-endpoints] seen-id persist failed: ${err instanceof Error ? err.message : String(err)}`,
          )
        }
      }
      return true
    },

    flushSync,
  }
}
