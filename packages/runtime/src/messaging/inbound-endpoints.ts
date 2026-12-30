/**
 * InboundEndpointStore — persists per-slug inbound provider endpoints.
 *
 * State is in-memory; endpoints persist to disk (debounced async write +
 * sync flush), mirroring the cursor-store pattern in inbound-watcher.ts and
 * the transmitter-binding store in transmitter-bindings.ts.
 *
 * Deduplication (`markSeen`) is a bounded FIFO per slug (cap 500 ids) with a
 * global cap (~5000), persisted to `<file>.seen.jsonl` so a daemon restart
 * does not re-accept a redelivered id.
 */

import { agentprotoHome } from "../agentproto-home.js"
import { join, resolve, dirname } from "node:path"
import { readFileSync, mkdirSync, writeFileSync, appendFileSync, renameSync, chmodSync, promises as fsp } from "node:fs"
import type { InboundProvider } from "./inbound-adapters.js"
import type { InboundRouteMode } from "./inbound-router.js"
import { judgeEntryRemoval, judgeEntryWrite } from "../operator-proof/telegram-entry.js"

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

  let persistTimer: ReturnType<typeof setTimeout> | null = null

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
        console.warn(
          `[inbound-endpoints] read failed, starting empty: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
      return out
    }

    try {
      const parsed = JSON.parse(raw) as Record<string, InboundEndpoint>
      for (const [key, endpoint] of Object.entries(parsed)) {
        out.set(key, endpoint)
      }
    } catch (err) {
      console.warn(
        `[inbound-endpoints] corrupt file, starting empty: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    return out
  }

  const endpoints = load()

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

  const snapshot = (): Record<string, InboundEndpoint> => {
    const out: Record<string, InboundEndpoint> = {}
    for (const [key, endpoint] of endpoints.entries()) out[key] = endpoint
    return out
  }

  const schedulePersist = (): void => {
    if (!persist) return
    if (persistTimer) clearTimeout(persistTimer)
    persistTimer = setTimeout(() => {
      void (async () => {
        try {
          const snap = snapshot()
          await fsp.mkdir(dirname(filePath), { recursive: true })
          // mode 0600 -- each endpoint's webhook secret is stored in
          // plaintext here (same tradeoff as transmitter-bindings.json),
          // matching every other credential-bearing file in this runtime
          // (telegram-bot-creds, pairing-registry, user-presets, ...). The
          // mode option only applies on file CREATION, so chmod explicitly
          // too -- an already-existing file (e.g. from before this fix)
          // would otherwise keep whatever permissions it already had.
          await fsp.writeFile(filePath, JSON.stringify(snap, null, 2) + "\n", { mode: 0o600 })
          await fsp.chmod(filePath, 0o600)
        } catch (err) {
          console.warn(
            `[inbound-endpoints] persist failed: ${err instanceof Error ? err.message : String(err)}`,
          )
        }
      })()
    }, debounceMs)
  }

  const flushSync = (): void => {
    if (!persist) return
    // A pending debounced write would otherwise still fire up to
    // debounceMs later, keeping the event loop alive past shutdown.
    if (persistTimer) {
      clearTimeout(persistTimer)
      persistTimer = null
    }
    try {
      const snap = snapshot()
      mkdirSync(dirname(filePath), { recursive: true })
      writeFileSync(filePath, JSON.stringify(snap, null, 2) + "\n", { mode: 0o600 })
      chmodSync(filePath, 0o600)
    } catch {
      // best-effort — never throw in shutdown path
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
      const ownerProof = judgeEntryWrite(endpoints.get(e.slug), e, join(dirname(filePath), "config.json"))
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
      }
      endpoints.set(e.slug, endpoint)
      schedulePersist()
      return endpoint
    },

    remove(slug: string): boolean {
      judgeEntryRemoval(endpoints.get(slug), join(dirname(filePath), "config.json"))
      const existed = endpoints.delete(slug)
      // Always forget the slug's seen ids, on disk too, so a re-created slug
      // does not inherit stale duplicates after a restart.
      if (seen.has(slug)) {
        totalSeen -= seen.get(slug)?.length ?? 0
        seen.delete(slug)
        writeSeenFile()
      }
      if (existed) schedulePersist()
      return existed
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
