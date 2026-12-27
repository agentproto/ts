/**
 * SessionFollowStore — persists `~/.agentproto/follows.json`.
 *
 * A "follow" lets one long-lived session (the FOLLOWER) be woken by the
 * lifecycle events of OTHER sessions matched by a selector — including root
 * sessions it did not spawn. The matching engine lives in `session-follow.ts`;
 * this file is only the record shape + persistence.
 *
 * Persistence model mirrors `sentinel-store.ts`: in-memory Map, loaded on
 * construct, debounced atomic write (per-process tmp file + rename, mode
 * 0600), synchronous flush at shutdown. A follow whose follower session no
 * longer exists is KEPT — the follower may be revived.
 */

import { agentprotoHome } from "../agentproto-home.js"
import { resolve, dirname, join } from "node:path"
import { readFileSync, mkdirSync, writeFileSync, chmodSync, renameSync, promises as fsp } from "node:fs"
import { ulid } from "../apps/state.js"
import { normalizeExpiresAt } from "../expires-at.js"
import type { FollowTriageFollowInput } from "./follow-triage.js"
import type { FollowSilentTurnsInput } from "./follow-silent-turns.js"

// ── Types ─────────────────────────────────────────────────────────────

/** The event kinds a follow can subscribe to. */
export const FOLLOW_EVENTS = [
  "turn-end",
  "awaiting-input",
  "exited",
  "crashed",
  "pr-opened",
  "pr-merged",
  "task-changed",
  "task-digest",
  "task-burst",
] as const
export type FollowEvent = (typeof FOLLOW_EVENTS)[number]
/** What a follow subscribes to when it names no events: everything but the
 *  opt-in `task-burst` (task-creation alerts, delivered for all boards). */
export const DEFAULT_FOLLOW_EVENTS: readonly FollowEvent[] = FOLLOW_EVENTS.filter(e => e !== "task-burst")

/** How a follow's digest is delivered: `next-turn` wakes the follower for a
 *  turn; `fyi` parks it in the follower's inbox without starting one. */
export const FOLLOW_URGENCIES = ["next-turn", "fyi"] as const
export type FollowUrgency = (typeof FOLLOW_URGENCIES)[number]
export const DEFAULT_FOLLOW_URGENCY: FollowUrgency = "next-turn"

export const DEFAULT_FOLLOW_BATCH_MS = 15_000
export const MAX_FOLLOW_BATCH_MS = 10 * 60_000

/** Default hard cap on a follow's life. Mirrors the cron scheduler's owned-job
 *  backstop: the follower-retirement sweep is what normally removes a follow
 *  when its recipient dies, and this only bounds one whose row lingers. */
export const DEFAULT_FOLLOW_TTL_MS = 7 * 24 * 60 * 60_000

export interface FollowSelector {
  /** Explicit session ids to follow (always match, regardless of `rootOnly`). */
  sessionIds?: string[]
  /** Follow every session that exists at EVENT time (auto-covers sessions
   *  spawned after the follow was created). */
  all?: boolean
  /** Match sessions whose cwd is this path or below it. */
  cwdPrefix?: string
  /** Follow task-board changes: deliver a `task-changed` whenever a task on
   *  THIS board changes (created, claimed, a status transition, or a release)
   *  by another actor — never a pure field edit. Independent of the session
   *  selector (`sessionIds`/`all`/`cwdPrefix` are ignored for these events). */
  boardId?: string
  /** Only sessions with no `parentSessionId`. Effective default: `true` when
   *  `all`, otherwise `false`. Stored resolved. */
  rootOnly?: boolean
}

export interface FollowExclude {
  sessionIds?: string[]
  labels?: string[]
}

export interface SessionFollow {
  /** `fol_<ulid>`, daemon-minted. */
  id: string
  /** Optional stable caller-chosen key: re-posting the same key updates the
   *  existing follow in place (UPSERT). */
  key?: string
  /** The session that gets woken. */
  follower: string
  /** ISO-8601 creation time. */
  createdAt: string
  selector: FollowSelector
  exclude?: FollowExclude
  /** Subscribed event kinds. Stored resolved (default: all of them). */
  events: FollowEvent[]
  /** Coalescing window per follower. Default 15000; 0 = next tick. */
  batchMs: number
  /** Drop turn-ends flagged `empty` (silent no-op turns). Default true. */
  skipEmptyTurns: boolean
  /** Ignore sessions descending from the follower. Default true. When false,
   *  they are delivered whenever the selector is broad (`all`/`cwdPrefix`),
   *  bypassing `rootOnly`/`cwdPrefix` like explicit ids. */
  excludeFollowerChildren: boolean
  /** Digest delivery mode. Default "next-turn"; records persisted before this
   *  field existed load as "next-turn". */
  urgency: FollowUrgency
  /** Per-follow triage block: classify each event `wake`/`fyi`/`drop` BEFORE
   *  the digest is allowed to wake the follower. Unset ⇒ the daemon default
   *  (`config.follow.triage`) applies; triage is OFF by default. */
  triage?: FollowTriageFollowInput
  /** Silent-turn markers for this follow (union with the daemon default):
   *  a completed turn ending with one of `texts` or after calling one of
   *  `tools` is dropped like an empty turn while `skipEmptyTurns` is true. */
  silentTurns?: FollowSilentTurnsInput
  /** ISO timestamp after which the wiring sweep removes the follow. Defaults
   *  to `createdAt + DEFAULT_FOLLOW_TTL_MS`; a follower that is gone/retired
   *  is removed sooner by the same sweep. */
  expiresAt?: string
  /** Remove the follow once every session in `selector.sessionIds` has ended
   *  (exited, killed or crashed) and its last digest is delivered. Stored
   *  resolved: true by default for a `sessionIds` selector; no effect for
   *  `all`/`cwdPrefix`/`boardId`. */
  untilExit?: boolean
  /** Never expires, and survives its follower being archived, replaced or
   *  forgotten: re-pointed at a live successor when there is one, else kept
   *  with its digests parked. Only the operator and its delegates may set it. */
  permanent?: true
  /** One-shot follow (`session_monitor` converted to a subscription): removed
   *  synchronously by {@link SessionFollowStore.consumeOnce} when it fires
   *  (once its claim, if any, did not skip the event), before any delivery. Never merged with another follow: it is matched by
   *  its own key only. Absent on records written before this field existed
   *  and on every standing follow. Not an argument of `session_follow`. */
  once?: true
}

/** Fully-resolved input for {@link SessionFollowStore.upsert}. */
export interface SessionFollowInput {
  key?: string
  follower: string
  selector: FollowSelector
  exclude?: FollowExclude
  events?: readonly FollowEvent[]
  batchMs?: number
  skipEmptyTurns?: boolean
  excludeFollowerChildren?: boolean
  urgency?: FollowUrgency
  triage?: FollowTriageFollowInput
  silentTurns?: FollowSilentTurnsInput
  expiresAt?: string
  untilExit?: boolean
  permanent?: boolean
  once?: boolean
}

export interface SessionFollowStore {
  get(id: string): SessionFollow | undefined
  /** Look up by id first, then by `key`. A key is scoped to its follower:
   *  pass `follower` to resolve it inside that follower's own follows. */
  find(idOrKey: string, follower?: string): SessionFollow | undefined
  list(filter?: { follower?: string }): SessionFollow[]
  /** UPSERT by (`follower`, `key`) when a key is given (keeps `id` +
   *  `createdAt`), else create. Two followers may use the same key. A follow of
   *  the same follower with an identical selector and exclusions is updated
   *  rather than duplicated (a second one would deliver every event twice). */
  upsert(input: SessionFollowInput): { follow: SessionFollow; created: boolean }
  /** Would {@link upsert} update an existing PERMANENT follow with this input? */
  replacesPermanent(input: SessionFollowInput): boolean
  /** Re-point a follow at another follower session (a revived follower). */
  setFollower(id: string, follower: string): SessionFollow | undefined
  /** A watched session was superseded (restart / continue-fresh / handoff):
   *  in every follow whose `selector.sessionIds` names `from`, swap it for
   *  `to`, so the follow keeps covering the lineage (same events, same key).
   *  Returns the follows that changed. */
  retargetSelectedSession(from: string, to: string): SessionFollow[]
  /** Remove by id or key (key scoped to `follower` when given). Tells the
   *  {@link onRemoved} listeners. */
  remove(idOrKey: string, follower?: string): SessionFollow | undefined
  /** A one-shot follow fires: remove it by id, synchronously, WITHOUT telling
   *  the {@link onRemoved} listeners (firing is not an outside removal).
   *  Returns undefined when it is already gone or is not a one-shot follow, so
   *  two events in the same tick fire it once. */
  consumeOnce(id: string): SessionFollow | undefined
  /** Listen to removals made by {@link remove} (operator, sweep, retirement,
   *  `untilExit`). Returns the unsubscribe function. */
  onRemoved(listener: (follow: SessionFollow) => void): () => void
  /** Synchronous flush for shutdown paths. */
  flushSync(): void
}

// ── Constants ─────────────────────────────────────────────────────────

export const FOLLOWS_FILE_PATH = (): string => resolve(agentprotoHome(), "follows.json")

const PERSIST_DEBOUNCE_MS = 1_500

let tmpSeq = 0

export function mintFollowId(nowMs: number = Date.now()): string {
  return `fol_${ulid(nowMs)}`
}

/** Apply the documented defaults to a raw input. */
export function resolveFollowDefaults(input: SessionFollowInput): Omit<SessionFollow, "id" | "createdAt"> {
  const selector: FollowSelector = { ...input.selector }
  if (selector.sessionIds) selector.sessionIds = [...new Set(selector.sessionIds)]
  selector.rootOnly = selector.rootOnly ?? selector.all === true
  const exclude =
    input.exclude && ((input.exclude.sessionIds?.length ?? 0) > 0 || (input.exclude.labels?.length ?? 0) > 0)
      ? {
          ...(input.exclude.sessionIds?.length ? { sessionIds: [...new Set(input.exclude.sessionIds)] } : {}),
          ...(input.exclude.labels?.length ? { labels: [...new Set(input.exclude.labels)] } : {}),
        }
      : undefined
  // An unparseable `expiresAt` is dropped so the default TTL applies instead
  // of the follow becoming immortal. Warn so a caller who sent a malformed
  // timestamp is not silently given a 7-day default.
  const expiresAt = normalizeExpiresAt(input.expiresAt)
  if (input.expiresAt !== undefined && expiresAt === undefined) {
    console.warn(
      `[session-follow-store] ignoring unparseable expiresAt ${JSON.stringify(input.expiresAt)}; using the default TTL`,
    )
  }
  return {
    ...(input.key ? { key: input.key } : {}),
    follower: input.follower,
    selector,
    ...(exclude ? { exclude } : {}),
    events: input.events && input.events.length > 0 ? [...new Set(input.events)] : [...DEFAULT_FOLLOW_EVENTS],
    batchMs: input.batchMs ?? DEFAULT_FOLLOW_BATCH_MS,
    skipEmptyTurns: input.skipEmptyTurns ?? true,
    excludeFollowerChildren: input.excludeFollowerChildren ?? true,
    urgency: input.urgency ?? DEFAULT_FOLLOW_URGENCY,
    ...(input.triage ? { triage: input.triage } : {}),
    ...(input.silentTurns ? { silentTurns: input.silentTurns } : {}),
    ...(expiresAt && input.permanent !== true ? { expiresAt } : {}),
    ...(input.permanent === true ? { permanent: true as const } : {}),
    ...(selector.sessionIds && selector.sessionIds.length > 0 ? { untilExit: input.untilExit ?? input.permanent !== true } : {}),
    ...(input.once === true ? { once: true as const } : {}),
  }
}

/** Order-independent identity of what a follow watches. */
function canonicalTarget(selector: FollowSelector, exclude: FollowExclude | undefined): string {
  const sorted = (xs: readonly string[] | undefined): string[] | undefined => (xs ? [...xs].sort() : undefined)
  const { sessionIds, ...rest } = selector
  return JSON.stringify([
    sessionIds ? { sessionIds: sorted(sessionIds) } : null,
    Object.fromEntries(Object.entries(rest).sort(([a], [b]) => (a < b ? -1 : 1))),
    exclude ? { sessionIds: sorted(exclude.sessionIds), labels: sorted(exclude.labels) } : null,
  ])
}

// ── Factory ───────────────────────────────────────────────────────────

export interface SessionFollowStoreOptions {
  /** Override persist path. Default ~/.agentproto/follows.json (or
   *  AGENTPROTO_HOME/follows.json). */
  filePath?: string
  /** Injectable clock for tests. */
  nowMs?: () => number
  /** Debounce interval for disk persistence. */
  debounceMs?: number
  /** Disable disk persistence (unit tests). Default true, unless `false`
   *  is passed; an explicit `filePath` implies persistence. */
  persist?: boolean
}

export function createSessionFollowStore(opts?: SessionFollowStoreOptions): SessionFollowStore {
  const filePath = opts?.filePath ?? FOLLOWS_FILE_PATH()
  const nowMs = opts?.nowMs ?? Date.now
  const debounceMs = opts?.debounceMs ?? PERSIST_DEBOUNCE_MS
  const persist = opts?.persist ?? true

  let persistTimer: ReturnType<typeof setTimeout> | null = null

  const load = (): Map<string, SessionFollow> => {
    const out = new Map<string, SessionFollow>()
    if (!persist) return out
    let raw: string
    try {
      raw = readFileSync(filePath, "utf8")
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn(
          `[session-follow-store] read failed, starting empty: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
      return out
    }
    try {
      const parsed = JSON.parse(raw) as Record<string, SessionFollow>
      for (const [id, follow] of Object.entries(parsed)) {
        if (follow && typeof follow === "object" && typeof follow.follower === "string") {
          out.set(id, { ...follow, urgency: follow.urgency === "fyi" ? "fyi" : DEFAULT_FOLLOW_URGENCY })
        }
      }
    } catch (err) {
      console.warn(
        `[session-follow-store] corrupt file, starting empty: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    return out
  }

  const follows = load()
  const removedListeners = new Set<(follow: SessionFollow) => void>()

  const snapshot = (): Record<string, SessionFollow> => {
    const out: Record<string, SessionFollow> = {}
    for (const [id, follow] of follows.entries()) out[id] = follow
    return out
  }

  const schedulePersist = (): void => {
    if (!persist) return
    if (persistTimer) clearTimeout(persistTimer)
    persistTimer = setTimeout(() => {
      persistTimer = null
      void (async () => {
        try {
          const snap = snapshot()
          await fsp.mkdir(dirname(filePath), { recursive: true })
          const tmp = `${filePath}.tmp.${process.pid}.${++tmpSeq}`
          await fsp.writeFile(tmp, JSON.stringify(snap, null, 2) + "\n", { mode: 0o600 })
          await fsp.chmod(tmp, 0o600)
          await fsp.rename(tmp, filePath)
        } catch (err) {
          console.warn(
            `[session-follow-store] persist failed: ${err instanceof Error ? err.message : String(err)}`,
          )
        }
      })()
    }, debounceMs)
    // Never keep the process alive just for a pending debounced write.
    persistTimer.unref?.()
  }

  const flushSync = (): void => {
    if (!persist) return
    if (persistTimer) {
      clearTimeout(persistTimer)
      persistTimer = null
    }
    try {
      mkdirSync(dirname(filePath), { recursive: true })
      const tmp = `${filePath}.tmp.${process.pid}.${++tmpSeq}`
      writeFileSync(tmp, JSON.stringify(snapshot(), null, 2) + "\n", { mode: 0o600 })
      chmodSync(tmp, 0o600)
      renameSync(tmp, filePath)
    } catch {
      // best-effort — never throw in the shutdown path
    }
  }

  const findByKey = (key: string, follower?: string): SessionFollow | undefined => {
    for (const f of follows.values()) {
      if (f.key === key && (follower === undefined || f.follower === follower)) return f
    }
    return undefined
  }

  /** The follow an upsert keyed `key` may replace: a one-shot follow only
   *  replaces a one-shot one, and a standing follow only a standing one. */
  const findForUpsert = (key: string, follower: string, once: boolean): SessionFollow | undefined => {
    for (const f of follows.values()) {
      if (f.key === key && f.follower === follower && (f.once === true) === once) return f
    }
    return undefined
  }

  /** A follow of the same follower with the very same selector and
   *  exclusions: a second one would only deliver every event twice. */
  const findIdentical = (
    follower: string,
    selector: FollowSelector,
    exclude: FollowExclude | undefined,
    key: string | undefined,
  ): SessionFollow | undefined => {
    const want = canonicalTarget(selector, exclude)
    // Two different explicit keys on a broad selector (`all`, `cwdPrefix`) are
    // two deliberate subscriptions; on explicit session ids they are the same
    // thing watched twice.
    const keysMayDiffer = (selector.sessionIds?.length ?? 0) > 0
    for (const f of follows.values()) {
      if (f.once === true || f.follower !== follower || canonicalTarget(f.selector, f.exclude) !== want) continue
      if (keysMayDiffer || !key || !f.key || f.key === key) return f
    }
    return undefined
  }

  return {
    get: id => follows.get(id),
    find: (idOrKey, follower) => follows.get(idOrKey) ?? findByKey(idOrKey, follower),
    list(filter) {
      const all = Array.from(follows.values())
      return filter?.follower ? all.filter(f => f.follower === filter.follower) : all
    },
    replacesPermanent(input) {
      const r = resolveFollowDefaults(input)
      const once = input.once === true
      const hit = (input.key ? findForUpsert(input.key, r.follower, once) : undefined) ??
        (once ? undefined : findIdentical(r.follower, r.selector, r.exclude, input.key))
      return hit?.permanent === true
    },
    upsert(input) {
      const resolved = resolveFollowDefaults(input)
      const once = input.once === true
      const existing =
        (input.key ? findForUpsert(input.key, resolved.follower, once) : undefined) ??
        (once ? undefined : findIdentical(resolved.follower, resolved.selector, resolved.exclude, input.key))
      if (existing) {
        const next: SessionFollow = {
          id: existing.id,
          createdAt: existing.createdAt,
          // The first follow keeps the key it was created with.
          ...resolved,
          ...(existing.key ? { key: existing.key } : {}),
          // An upsert-by-key that omits `expiresAt` keeps the existing cap.
          // A permanent follow stays permanent (and expiry-free) across an upsert.
          ...(existing.permanent ? { permanent: true as const } : {}),
          ...(resolved.expiresAt || resolved.permanent || existing.permanent ? {} : existing.expiresAt ? { expiresAt: existing.expiresAt } : {}),
        }
        if (next.permanent) delete next.expiresAt
        follows.set(existing.id, next)
        schedulePersist()
        return { follow: next, created: false }
      }
      const now = nowMs()
      const follow: SessionFollow = {
        id: mintFollowId(now),
        createdAt: new Date(now).toISOString(),
        ...resolved,
        // Same backstop as an owned cron job: the follower-retirement sweep is
        // the primary lifecycle, this bounds a row that lingers.
        ...(resolved.expiresAt || resolved.permanent
          ? {}
          : { expiresAt: new Date(now + DEFAULT_FOLLOW_TTL_MS).toISOString() }),
      }
      follows.set(follow.id, follow)
      schedulePersist()
      return { follow, created: true }
    },
    setFollower(id, follower) {
      const existing = follows.get(id)
      if (!existing) return undefined
      const next = { ...existing, follower }
      follows.set(id, next)
      schedulePersist()
      return next
    },
    retargetSelectedSession(from, to) {
      const changed: SessionFollow[] = []
      if (from === to) return changed
      for (const [id, existing] of follows) {
        const ids = existing.selector.sessionIds
        if (!ids?.includes(from)) continue
        const sessionIds = [...new Set(ids.map(x => (x === from ? to : x)))]
        const next = { ...existing, selector: { ...existing.selector, sessionIds } }
        follows.set(id, next)
        changed.push(next)
      }
      if (changed.length > 0) schedulePersist()
      return changed
    },
    remove(idOrKey, follower) {
      const existing = follows.get(idOrKey) ?? findByKey(idOrKey, follower)
      if (!existing) return undefined
      follows.delete(existing.id)
      schedulePersist()
      for (const listener of [...removedListeners]) {
        try {
          listener(existing)
        } catch (err) {
          console.warn(`[session-follow-store] removal listener failed: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
      return existing
    },
    consumeOnce(id) {
      const existing = follows.get(id)
      if (!existing || existing.once !== true) return undefined
      follows.delete(id)
      schedulePersist()
      return existing
    },
    onRemoved(listener) {
      removedListeners.add(listener)
      return () => {
        removedListeners.delete(listener)
      }
    },
    flushSync,
  }
}
