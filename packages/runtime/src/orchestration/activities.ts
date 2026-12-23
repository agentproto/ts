/**
 * Activity ledger v1 — the side-effecting PROJECTOR.
 *
 * Sits on the session event bus and keeps the pure projection
 * (`activity-projection.ts`) fresh: on each incoming lifecycle event it
 * re-projects the owner(s) that event can have touched, diffs each record
 * against an in-memory last-projection cache (keyed by the deterministic
 * activity id), and emits `activity:changed` for records whose
 * state/waitingOn actually changed. Because EventRing distributes via
 * `onAny` (`event-ring.ts`), `session_events_poll`, SSE `/events`, and the
 * webhook notifier all carry the new event with no second cursor.
 *
 * **Projection, not a registry** (the repo has ruled twice against
 * registries that mirror derivable state — see `supervisor.ts`'s
 * session→policy note and `worktree/src/status.ts`): `list()` RECOMPUTES
 * from the owners on every call; the cache exists only so the diff knows
 * what it last announced, and deleting it costs nothing but a burst of
 * re-announcements. Deterministic ids make re-projection idempotent.
 *
 * Strictly best-effort: the bus handler and every per-owner projection are
 * wrapped so a throwing owner `list()` can never escape a bus callback.
 * The handler ignores `activity:changed` itself — the projector must never
 * re-enter off its own emissions.
 *
 * Owner inputs are narrow STRUCTURAL slices (the reconciler's
 * `ReconcilerRegistry` pattern): the real `SessionsRegistry`, supervisor,
 * and runners satisfy them, and tests fake them without casts.
 *
 * The one ASYNC enrichment — PR settlement — stays outside the projection:
 * the injected {@link PrStateResolver} port (CLI-wired, the `OpenPrResolver`
 * pattern) fills a memoized url→state map at `session:exited` and on a
 * bounded periodic sweep, and the pure pr mapper merely READS that map, so
 * `list()` never awaits and the runtime never touches a forge.
 */

import type { SessionEvent, SessionEventBus } from "../sessions/event-bus.js"
import type { PrTextLinker } from "./task-links.js"
import {
  filterActivities,
  isTerminalActivityState,
  linkTasks,
  policyToActivities,
  prToActivities,
  turnToActivities,
  uniqueOpenedPrs,
  workflowToActivities,
  type ActivityListFilter,
  type ActivityPolicySlice,
  type ActivityPrSession,
  type ActivityRecord,
  type ActivitySource,
  type ActivityTaskSlice,
  type ActivityTurnSession,
  type ActivityWaitingOn,
  type ActivityWorkflowRunSlice,
  type PrResolvedState,
} from "./activity-projection.js"

/** A session as the projector reads it: the turn slice + the PR slice.
 *  The full `SessionDescriptor` satisfies this structurally. */
export interface ActivityProjectorSession extends ActivityTurnSession, ActivityPrSession {
  /** Archived rows are left out, like the registry's no-arg `list()` does. */
  archived?: boolean
}

/** The registry slice the projector needs — structurally satisfied by the
 *  full `SessionsRegistry` (whose no-arg `list()` already excludes archived
 *  sessions, which is exactly the v1 `pr` scoping), and by a trivial fake in
 *  tests. */
export interface ActivityProjectorRegistry {
  list(): readonly ActivityProjectorSession[]
  /** One row by id. When present, an event that names its sessions
   *  re-projects only those rows instead of the whole `list()`. */
  get?(id: string): ActivityProjectorSession | undefined
}

/** The supervisor slice — structurally satisfied by
 *  `CompletionPolicySupervisor` (same `list()` that `policy_list` reads). */
export interface ActivityPolicyLister {
  list(): readonly ActivityPolicySlice[]
}

/** The workflow-runner slice — structurally satisfied by `WorkflowRunner`. */
export interface ActivityWorkflowLister {
  list(): readonly ActivityWorkflowRunSlice[]
}

/** The task-ledger slice — structurally satisfied by `TaskLedger` (whose
 *  `snapshot()` returns every task, all boards; the scoped `list()` would
 *  hide boards the join must see). Enriches `turn`/`policy` activities with
 *  `taskId` at read time. */
export interface ActivityTaskLister {
  snapshot(): readonly ActivityTaskSlice[]
  /** Write a final PR verdict on the tasks carrying `url` (the ledger's link writer). */
  settlePr?(url: string, state: "merged" | "closed", mergedAt?: string): unknown
}

/**
 * Resolve a PR url's current forge state — `null` when it could not be
 * resolved (no `gh`, unreachable forge, non-GitHub url; never a throw the
 * projector has to guard beyond a catch). Injected by the CLI host because
 * forge access runs over `@agentproto/worktree`, a dependency the runtime
 * deliberately does not take (the {@link OpenPrResolver} pattern). Omitted →
 * `pr` activities stay pending on the forge forever (the v1 behaviour).
 */
export type PrStateResolver = (prUrl: string) => Promise<PrResolvedState | PrResolution | null>

/** A resolved PR state plus, for a merged PR, the forge's real merge time.
 *  A resolver may return this instead of the bare state so the projector
 *  can stamp the `pr-merged` activity with WHEN it merged, not when the
 *  daemon first noticed. */
export interface PrResolution {
  state: PrResolvedState
  /** ISO 8601 merge time (merged PRs only). */
  mergedAt?: string
}

export { createPrTextLinker, type PrTextLinker, type PrTextReader } from "./task-links.js"

export interface ActivityProjector {
  /** Recompute the full projection from the owners and filter it. Never
   *  answered from the cache — this is a projection, not a registry. */
  list(filter?: ActivityListFilter): ActivityRecord[]
  /**
   * Block until the activity with `id` next announces a change
   * (`activity:changed` — its state/waitingOn actually moved), resolving
   * with the freshly-projected record. Resolves IMMEDIATELY when the id is
   * already terminal (terminal records are immutable — nothing further will
   * ever announce), and with `null` when `timeoutMs` (default 25s) elapses
   * with no change. An id that doesn't exist yet is a legitimate wait — the
   * record may appear (and announce) during the window; callers wanting a
   * fast 404 check `list({includeTerminal:true})` themselves (the
   * `GET /activities/:id/wait` route does).
   */
  wait(id: string, opts?: { timeoutMs?: number }): Promise<ActivityRecord | null>
  /** Detach the bus subscription + refresh timer and clear the caches. */
  dispose(): void
}

// Which projection owner each activity source belongs to — used to scope
// the vanished-record sweep of a per-owner re-projection so one owner's
// diff can never evict another owner's cached rows. `cron` maps to nothing
// (no cron activities in v1).
type ActivityOwner = "session" | "supervisor" | "workflow"
const OWNER_OF_SOURCE: Record<ActivitySource, ActivityOwner | undefined> = {
  session: "session",
  "code-host": "session",
  supervisor: "supervisor",
  workflow: "workflow",
  cron: undefined,
}

/** Stable comparison key for a waitingOn — the diff cares about the blocker
 *  identity (kind + refs + detail), not object identity. */
function waitingOnKey(w: ActivityWaitingOn | undefined): string {
  if (!w) return ""
  return `${w.kind}|${w.refs.join(",")}|${w.detail ?? ""}`
}

/** How often the bounded periodic PR-settlement sweep re-asks the forge
 *  about still-open PR urls. Deliberately lazy — a PR usually merges well
 *  after its session exited, so the sweep (not the exit checkpoint) is what
 *  eventually settles it, and 5 minutes of latency on a read-model flag is
 *  fine. */
export const PR_SETTLE_SWEEP_INTERVAL_MS = 5 * 60_000
/** Cap on forge round-trips per sweep, so a registry full of open PRs can
 *  never turn the timer into a forge hammer. Unresolved urls wait for a
 *  later sweep: the sweep walks the url list with a rotating cursor. */
const PR_SETTLE_SWEEP_MAX_URLS = 10

export function createActivityProjector(opts: {
  registry: ActivityProjectorRegistry
  sessionEvents: SessionEventBus
  supervisor: ActivityPolicyLister
  workflowRunner?: ActivityWorkflowLister
  taskLedger?: ActivityTaskLister
  /** Optional forge port for PR settlement — see {@link PrStateResolver}. */
  resolvePrState?: PrStateResolver
  /** Retries the PR text reads that failed when the PR was opened. */
  prText?: PrTextLinker
}): ActivityProjector {
  // Last-announced projection, keyed by deterministic activity id. ONLY for
  // diffing — never the answer to `list()`. Deletable at any time; the cost
  // is a one-off burst of re-announcements, never wrong data.
  const cache = new Map<string, ActivityRecord>()

  // Memoized forge verdicts per PR url, read by the (pure) pr mapper via a
  // lookup. `merged`/`closed` are immutable so they are never re-resolved;
  // `open` is re-checked by later passes. Unlike the diff cache this one is
  // NOT freely deletable state derived from the owners — it is the projector's
  // own enrichment — but losing it only regresses records to pending-on-forge
  // until the next settlement pass, never to wrong data.
  const prStates = new Map<string, PrResolvedState>()
  const prMergedAt = new Map<string, string>()
  // Where the next sweep starts in the combined url list (rotates, so the
  // urls past the per-sweep cap are reached instead of starved).
  let sweepCursor = 0

  // Per-record-source containment INSIDE each owner: one malformed row (a
  // legacy persisted policy, a poisoned session, a bad run) is warned about
  // — naming the offending row, so the warning is actionable — and skipped;
  // its siblings still project. `list()`'s per-owner wrap stays as the outer
  // net for failures OUTSIDE these loops (`registry.list()` itself,
  // `linkTasks`, …).
  const projectSession = (session: ActivityProjectorSession, now: string): ActivityRecord[] => {
    try {
      return [
        ...turnToActivities(session, { now }),
        ...prToActivities(session, {
          resolvedPrState: url => prStates.get(url),
          resolvedPrMergedAt: url => prMergedAt.get(url),
        }),
      ]
    } catch (err) {
      console.warn(`[activities] session "${session.id}" projection failed; skipping its records`, err)
      return []
    }
  }

  const projectOwnerRaw = (owner: ActivityOwner): ActivityRecord[] => {
    switch (owner) {
      case "session": {
        // One clock read per projection pass — the mappers themselves stay
        // pure (staleSince is derived from the `now` we hand them, settled
        // PR states from the `resolvedPrState` lookup).
        const now = new Date().toISOString()
        const out: ActivityRecord[] = []
        for (const session of opts.registry.list()) out.push(...projectSession(session, now))
        return out
      }
      case "supervisor": {
        const out: ActivityRecord[] = []
        for (const policy of opts.supervisor.list()) {
          try {
            out.push(...policyToActivities(policy))
          } catch (err) {
            console.warn(
              `[activities] policy "${policy.policyId}" projection failed; skipping its records`,
              err,
            )
          }
        }
        return out
      }
      case "workflow": {
        const out: ActivityRecord[] = []
        for (const run of opts.workflowRunner ? opts.workflowRunner.list() : []) {
          try {
            out.push(...workflowToActivities(run))
          } catch (err) {
            console.warn(
              `[activities] workflow run "${run.runId}" projection failed; skipping its records`,
              err,
            )
          }
        }
        return out
      }
    }
  }

  // Enrich `turn`/`policy` records with the Task they advance — a read-time
  // join over the ledger's edges, applied only to the two owners whose kinds
  // can link (a session's turn, a policy's verify gate). No ledger → no join.
  const projectOwner = (owner: ActivityOwner): ActivityRecord[] => {
    const recs = projectOwnerRaw(owner)
    return opts.taskLedger && (owner === "session" || owner === "supervisor")
      ? linkTasks(recs, opts.taskLedger.snapshot())
      : recs
  }

  /**
   * Re-project one owner and reconcile the cache. `announce: false` is the
   * construction-time prime: pre-existing state (persisted policies, runs
   * reloaded at boot) is cached silently — it isn't a *change*.
   */
  const reprojectOwner = (owner: ActivityOwner, announce: boolean): void => {
    reconcile(projectOwner(owner), announce, rec => OWNER_OF_SOURCE[rec.source] === owner)
  }

  /**
   * Re-project only the named sessions' records (`registry.get`), the
   * per-event path: one event used to re-run the whole `list()`, every row
   * stamped, for a change that can only move the rows it names. A row that
   * is gone or archived drops its cached records, as a full pass would.
   */
  const reprojectSessions = (get: (id: string) => ActivityProjectorSession | undefined, ids: ReadonlySet<string>): void => {
    const now = new Date().toISOString()
    const recs: ActivityRecord[] = []
    for (const id of ids) {
      const session = get(id)
      if (session && !session.archived) recs.push(...projectSession(session, now))
    }
    const next = opts.taskLedger ? linkTasks(recs, opts.taskLedger.snapshot()) : recs
    reconcile(next, true, rec => OWNER_OF_SOURCE[rec.source] === "session" && rec.sessionId !== undefined && ids.has(rec.sessionId))
  }

  /** Diff `next` against the cache and announce what moved; `mine` scopes the
   *  vanished-record sweep to the records this pass re-projected. */
  const reconcile = (next: readonly ActivityRecord[], announce: boolean, mine: (rec: ActivityRecord) => boolean): void => {
    const seen = new Set<string>()
    for (const rec of next) {
      seen.add(rec.id)
      const prev = cache.get(rec.id)
      const changed =
        !prev ||
        prev.state !== rec.state ||
        prev.taskId !== rec.taskId ||
        waitingOnKey(prev.waitingOn) !== waitingOnKey(rec.waitingOn)
      // Always keep the freshest snapshot so later diffs compare against
      // what was last projected, even when nothing announcement-worthy moved.
      cache.set(rec.id, rec)
      if (changed && announce) {
        opts.sessionEvents.emit({
          type: "activity:changed",
          activity: rec,
          ts: new Date().toISOString(),
        })
      }
    }
    // Drop THIS owner's vanished ids (e.g. a session removed from the
    // registry). Silent — disappearance is not a state transition, and
    // records normally settle into a terminal state rather than vanish.
    for (const [id, rec] of cache) {
      if (mine(rec) && !seen.has(id)) cache.delete(id)
    }
  }

  /**
   * Which owners an incoming event can have moved. `policy:*` only moves
   * policy state; `session:*` can move everything (a turn-end flips a
   * watching policy to gating and advances workflow steps WITHOUT any
   * policy/run event of its own); `cron:*` moves nothing in v1; and our own
   * `activity:changed` moves nothing — the re-entrance guard.
   */
  /** The sessions an event names, or undefined when it names none (then the
   *  caller keeps the full pass). Ids under other names are listed per event
   *  type; the `sessionId` / `*SessionId` rule stays as the net that covers a
   *  new field of that shape without an edit here. */
  const sessionsNamedBy = (ev: SessionEvent): Set<string> | undefined => {
    const ids = new Set<string>()
    for (const [key, value] of Object.entries(ev)) {
      if ((key === "sessionId" || key.endsWith("SessionId")) && typeof value === "string" && value) ids.add(value)
    }
    switch (ev.type) {
      case "session:turn-retry":
        if (ev.migratedTo) ids.add(ev.migratedTo)
        break
      case "session:lineage-handover":
        for (const id of [...ev.adopted, ...ev.skipped]) ids.add(id)
        break
      case "session:pinned-reordered":
        for (const id of ev.ids) ids.add(id)
        break
    }
    return ids.size > 0 ? ids : undefined
  }

  const ownersTouchedBy = (type: SessionEvent["type"]): readonly ActivityOwner[] => {
    if (type === "activity:changed" || type === "pr:settled" || type.startsWith("task:burst")) return []
    // A task claim/close moves no owner's *state*, but it can change the
    // `taskId` join on turn + policy activities — re-project those two. A
    // system batch is ONE `bulk` event, so it costs one pass, not one per task.
    if (type === "task:changed") return ["session", "supervisor"]
    if (type.startsWith("policy:")) return ["supervisor"]
    if (type.startsWith("cron:")) return []
    return ["session", "supervisor", "workflow"]
  }

  // ── PR settlement (the injected forge port) ────────────────────────
  // A pr activity is pending-on-forge until the forge says merged/closed.
  // Resolution is ASYNC (a real forge round-trip), so it can't live inside
  // the synchronous projection — instead these passes update `prStates` and
  // re-project the session owner, whose diff announces any pr record that
  // just settled (pending → done/cancelled). Two triggers, both best-effort:
  // `session:exited` (the natural checkpoint for that session's PRs) and a
  // bounded periodic sweep (a PR usually merges AFTER its session exited,
  // so exit-time alone would almost never observe the settlement).

  /** Un-settled PR urls currently projected — at most `max`, deduped. */
  const unsettledPrUrls = (sessions: readonly ActivityProjectorSession[], max: number): string[] => {
    const urls: string[] = []
    const seen = new Set<string>()
    for (const session of sessions) {
      // Canonical urls: the projection looks verdicts up by the same key.
      for (const pr of uniqueOpenedPrs(session.openedPrs)) {
        const known = prStates.get(pr.url)
        if (known === "merged" || known === "closed") continue
        if (seen.has(pr.url)) continue
        seen.add(pr.url)
        urls.push(pr.url)
        if (urls.length >= max) return urls
      }
    }
    return urls
  }

  /** The urls one sweep asks the forge about: PRs opened by registry sessions
   *  plus PRs linked on open tasks (which outlive their session), deduped,
   *  at most `max`, starting at a cursor that advances each call. A verdict
   *  already written on a task is adopted instead of re-asked. */
  const sweepUrls = (max: number): string[] => {
    const tasks = opts.taskLedger?.snapshot() ?? []
    let adopted = false
    for (const task of tasks) {
      for (const pr of task.prs ?? []) {
        const known = prStates.get(pr.url)
        if (!pr.state && (known === "merged" || known === "closed")) {
          // The verdict is known here but the task write was lost: write it again.
          try {
            opts.taskLedger?.settlePr?.(pr.url, known, prMergedAt.get(pr.url))
          } catch {
            // Swallowed — retried on the next sweep.
          }
        }
        if (!pr.state || known !== undefined) continue
        prStates.set(pr.url, pr.state)
        if (pr.mergedAt) prMergedAt.set(pr.url, pr.mergedAt)
        adopted = true
      }
    }
    if (adopted) reprojectOwner("session", true)
    const all = new Set<string>(unsettledPrUrls(opts.registry.list(), Infinity))
    for (const task of tasks) {
      if (task.status === "done" || task.status === "failed" || task.status === "cancelled") continue
      for (const pr of task.prs ?? []) {
        const known = prStates.get(pr.url)
        if (!pr.state && known !== "merged" && known !== "closed") all.add(pr.url)
      }
    }
    const list = [...all]
    if (list.length <= max) return list
    const start = sweepCursor % list.length
    sweepCursor = (start + max) % list.length
    return [...list.slice(start), ...list.slice(0, start)].slice(0, max)
  }

  /** Resolve each url through the port, update the memo, and re-project the
   *  session owner (announcing) when any verdict actually moved. */
  const settleUrls = async (urls: readonly string[]): Promise<void> => {
    const resolvePrState = opts.resolvePrState
    if (!resolvePrState || urls.length === 0) return
    let moved = false
    for (const url of urls) {
      const resolved = await resolvePrState(url).catch((): null => null)
      if (resolved === null) continue
      const state = typeof resolved === "string" ? resolved : resolved.state
      const mergedAt = typeof resolved === "string" ? undefined : resolved.mergedAt
      if (state === "merged" && mergedAt) prMergedAt.set(url, mergedAt)
      if (prStates.get(url) === state) continue
      prStates.set(url, state)
      moved = true
      if (state === "merged" || state === "closed") {
        try {
          opts.taskLedger?.settlePr?.(url, state, mergedAt)
        } catch {
          // Swallowed — the next sweep writes the verdict on the tasks again.
        }
        opts.sessionEvents.emit({ type: "pr:settled", url, state, ...(mergedAt ? { mergedAt } : {}), ts: new Date().toISOString() })
      }
    }
    if (moved) reprojectOwner("session", true)
  }

  const settleSessionPrs = (sessionId: string): void => {
    if (!opts.resolvePrState) return
    const session = opts.registry.get
      ? opts.registry.get(sessionId)
      : opts.registry.list().find(s => s.id === sessionId)
    if (!session) return
    // Fire-and-forget: a settlement error must never escape the bus callback
    // (the reconciler's `safeReconcile` idiom).
    void settleUrls(unsettledPrUrls([session], PR_SETTLE_SWEEP_MAX_URLS)).catch(() => {})
  }

  const handler = (ev: SessionEvent): void => {
    const named = sessionsNamedBy(ev)
    for (const owner of ownersTouchedBy(ev.type)) {
      // Best-effort per owner: one throwing owner list() must neither escape
      // the bus callback nor starve the remaining owners of their diff.
      try {
        const get = opts.registry.get?.bind(opts.registry)
        // `task:changed` moves the task join of any row: it keeps the full pass.
        if (owner === "session" && get && named && ev.type !== "task:changed") reprojectSessions(get, named)
        else reprojectOwner(owner, true)
      } catch {
        // Swallowed — the next event re-projects from scratch anyway.
      }
    }
    // The async settlement checkpoint rides AFTER the synchronous diff so it
    // observes (and can later flip) the freshly-cached pending pr records.
    if (ev.type === "session:exited") {
      try {
        settleSessionPrs(ev.sessionId)
      } catch {
        // Swallowed — the periodic sweep retries.
      }
    }
  }

  // Prime the cache from current owner state WITHOUT announcing, so a daemon
  // booting over persisted policies/runs doesn't spray `activity:changed`
  // for state nothing changed. Best-effort like every other pass.
  for (const owner of ["session", "supervisor", "workflow"] as const) {
    try {
      reprojectOwner(owner, false)
    } catch {
      // Swallowed — first event re-projects.
    }
  }

  const unsubscribe = opts.sessionEvents.onAny(handler)

  // The bounded periodic sweep — only armed when the port is wired, and
  // `unref`ed so an idle daemon can still exit. Each tick is one bounded
  // batch of forge round-trips; anything left over waits for the next tick.
  const sweepTimer = opts.resolvePrState
    ? setInterval(() => {
        try {
          void settleUrls(sweepUrls(PR_SETTLE_SWEEP_MAX_URLS)).catch(() => {})
          void opts.prText?.retryPending(PR_SETTLE_SWEEP_MAX_URLS).catch(() => {})
        } catch {
          // Swallowed — a throwing registry list() must not kill the timer.
        }
      }, PR_SETTLE_SWEEP_INTERVAL_MS)
    : undefined
  sweepTimer?.unref()

  const list = (filter: ActivityListFilter = {}): ActivityRecord[] => {
    // Best-effort per owner, mirroring the bus handler: one malformed owner
    // (e.g. a persisted slice the mapper can't digest) is warned about and
    // SKIPPED — it must never throw out of `list()` and take the whole
    // read-model down with it.
    const all: ActivityRecord[] = []
    for (const owner of ["session", "supervisor", "workflow"] as const) {
      try {
        all.push(...projectOwner(owner))
      } catch (err) {
        console.warn(`[activities] owner "${owner}" projection failed; skipping its records`, err)
      }
    }
    return filterActivities(all, filter)
  }

  return {
    list,
    wait(id, waitOpts = {}) {
      const { timeoutMs = 25_000 } = waitOpts
      // Fast path: already terminal — immutable, nothing will ever announce
      // again, so blocking would only ride out the timeout for no answer.
      const current = list({ includeTerminal: true }).find(rec => rec.id === id)
      if (current && isTerminalActivityState(current.state)) {
        return Promise.resolve(current)
      }
      // Otherwise resolve on the first `activity:changed` for this id (the
      // projector's own diff is the single announcer, so "changed" here means
      // state/waitingOn really moved) — or null on timeout. Same
      // subscribe-then-race shape as `monitorPolicyWait`.
      return new Promise(resolve => {
        let settled = false
        const finish = (value: ActivityRecord | null): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          unsubscribeWait()
          resolve(value)
        }
        const timer = setTimeout(() => finish(null), timeoutMs)
        const unsubscribeWait = opts.sessionEvents.on("activity:changed", ev => {
          if (ev.activity.id === id) finish(ev.activity)
        })
      })
    },
    dispose() {
      unsubscribe()
      if (sweepTimer) clearInterval(sweepTimer)
      cache.clear()
      prStates.clear()
      prMergedAt.clear()
      opts.prText?.clear()
      sweepCursor = 0
    },
  }
}
