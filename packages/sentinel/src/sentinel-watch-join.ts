/**
 * One live sentinel per (subject, target session), whichever path asks for it.
 *
 * Two paths create session-target watches on a PR: the PR auto-link
 * (`sentinel-autolink.ts`, fired when a session's PR is recorded) and an
 * explicit `sentinel_watch` / `POST /sentinels` (`sentinel-tools.ts`), which a
 * client hook may call right after `gh pr create`. Both fire within
 * milliseconds of each other, and the store only learns about a sentinel once
 * its provider `create()` resolved, so a check-then-create on each side lets
 * both pass and leaves twins that deliver every event twice.
 *
 * Both paths therefore take the same per-(store, subject, session) lock here,
 * re-read the store under it, and join the covering sentinel when there is
 * one (`mergeIntoExisting`) instead of creating another.
 */

import type { MessageUrgency } from "./local-types.js"
import type { SentinelProviderHandle, SentinelUntil } from "./sentinel-providers/types.js"
import type { Sentinel, SentinelStatus, SentinelStore } from "./sentinel-store.js"

/** Statuses whose watch is still live, so a new request can join it. */
const REUSABLE_STATUSES: ReadonlySet<SentinelStatus> = new Set(["active", "orphaned"])

const URGENCY_ORDER: readonly MessageUrgency[] = ["fyi", "next-turn", "steer", "interrupt"]

function higherUrgency(a: MessageUrgency, b: MessageUrgency): MessageUrgency {
  return URGENCY_ORDER.indexOf(b) > URGENCY_ORDER.indexOf(a) ? b : a
}

/** The live session-target sentinel already watching exactly `subject` for
 *  `sessionId` (one clause, same subject), oldest first. With an explicit
 *  `provider`, only a sentinel on that provider counts: asking for another
 *  backend on purpose is not a duplicate request. */
export function findCoveringWatch(
  store: SentinelStore,
  subject: string,
  sessionId: string,
  provider: string | undefined,
): Sentinel | undefined {
  return store
    .list()
    .filter(
      s =>
        REUSABLE_STATUSES.has(s.status) &&
        s.spec.target.kind === "session" &&
        s.spec.target.sessionId === sessionId &&
        s.spec.match.length === 1 &&
        s.spec.match[0]!.subject === subject &&
        (provider === undefined || s.provider === provider),
    )
    .sort((a, b) => a.createdTs - b.createdTs)[0]
}

/** Union of two type lists, where `undefined` means the provider's defaults.
 *  Returns `null` when the union cannot be computed without narrowing (the
 *  defaults are unknown). */
function unionTypes(
  existing: readonly string[] | undefined,
  requested: readonly string[] | undefined,
  defaults: readonly string[] | undefined,
): string[] | undefined | null {
  const a = existing && existing.length > 0 ? existing : undefined
  const b = requested && requested.length > 0 ? requested : undefined
  if (!a && !b) return undefined
  const left = a ?? defaults
  const right = b ?? defaults
  if (!left || !right) return null
  return [...new Set([...left, ...right])]
}

/** Lock key for a (subject, target session) pair. */
export function watchLockKey(subject: string, sessionId: string): string {
  return `${subject}\u0000${sessionId}`
}

/** Serialises watch requests per (store, subject, session), so two concurrent
 *  requests for the same pair (from either path) cannot both pass the
 *  "already covered" check before either sentinel is stored. */
const watchLocks = new WeakMap<SentinelStore, Map<string, Promise<unknown>>>()

export async function withWatchLock<T>(store: SentinelStore, key: string, fn: () => Promise<T>): Promise<T> {
  let locks = watchLocks.get(store)
  if (!locks) {
    locks = new Map()
    watchLocks.set(store, locks)
  }
  const previous = locks.get(key) ?? Promise.resolve()
  const run = previous.then(fn, fn)
  const settled = run.then(
    () => undefined,
    () => undefined,
  )
  locks.set(key, settled)
  try {
    return await run
  } finally {
    if (locks.get(key) === settled) locks.delete(key)
  }
}

export interface WatchJoinRequest {
  types: string[] | undefined
  until: SentinelUntil
  explicitUntil: boolean
  urgency?: MessageUrgency
  batchMs?: number
  expiresAt?: string
}

/** Joins a watch request into the sentinel that already covers it: types are
 *  unioned, the more eager urgency and the longer lifetime win, an explicit
 *  `batchMs`/`expiresAt` replaces the old one. Returns null when the request
 *  cannot be merged without losing something it asked for (types the backend
 *  filters remotely), so the caller decides what to do instead. */
export async function mergeIntoExisting(
  deps: {
    store: SentinelStore
    resolveProvider: (slug: string) => Promise<SentinelProviderHandle | null>
  },
  existing: Sentinel,
  input: WatchJoinRequest,
): Promise<Sentinel | null> {
  const target = existing.spec.target
  if (target.kind !== "session") return null
  const clause = existing.spec.match[0]!
  const needsDefaults = !(clause.types && clause.types.length > 0) || !(input.types && input.types.length > 0)
  const provider = needsDefaults ? await deps.resolveProvider(existing.provider) : null
  const merged = unionTypes(clause.types, input.types, provider?.defaultTypes(clause.subject))
  const sameTypes = (a: readonly string[] | undefined, b: readonly string[] | undefined): boolean =>
    (a ?? []).length === (b ?? []).length && (a ?? []).every(t => (b ?? []).includes(t))
  let types = clause.types
  if (merged === null) {
    // Defaults unknown: keep the existing (default) types rather than narrow.
  } else if (!sameTypes(merged, clause.types)) {
    // A backend that subscribes remotely per type (agentpush) would not start
    // sending the new types just because the record lists them.
    if (existing.provider === "agentpush") return null
    types = merged
  }

  const until: SentinelUntil =
    input.explicitUntil && input.until.kind === "never" ? { kind: "never" } : existing.spec.until
  const urgency = input.urgency ? higherUrgency(target.urgency, input.urgency) : target.urgency
  const batchMs = input.batchMs !== undefined ? input.batchMs : target.batchMs
  const updated = deps.store.update(existing.id, {
    spec: {
      ...existing.spec,
      match: [{ ...clause, ...(types !== undefined ? { types } : {}) }],
      until,
      target: { ...target, urgency, ...(batchMs !== undefined ? { batchMs } : {}) },
    },
    ...(existing.status === "orphaned" ? { status: "active" as const } : {}),
    ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
  })
  return updated ?? null
}
