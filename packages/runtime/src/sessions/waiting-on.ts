/**
 * `waitingOn`: what an idle session is passively waiting on.
 *
 * A session that ended its turn is not necessarily done: something the daemon
 * knows about will wake it (a follow on another session, a watch on a pull
 * request, a scheduled prompt, an approval a human has to decide, a restart
 * the daemon will run on its own). This module turns those facts into a short,
 * stable list of {@link SessionWaitRef} entries stamped on the descriptor at
 * read time.
 *
 * Two halves:
 *
 *  - {@link buildWaitingOnIndex} groups the cross-session sources (follows,
 *    watches, schedules, approvals) by session id. Each source is an injected,
 *    optional provider, read exactly once per build, so a `list()` over N
 *    sessions costs O(sources), never O(sessions x sources). The module
 *    imports no store: whoever owns the stores (the daemon bootstrap) adapts
 *    them to the structural shapes below.
 *  - {@link rowWaitRefs} derives the entries already present on one row
 *    (live background tasks, busy sub-agents, waiting supervisors, inbox
 *    wait, scheduled restart or turn retry), and {@link finalizeWaitingOn}
 *    merges both, sorts and caps them.
 *
 * Stability contract (the list feeds a strong ETag): every value is either an
 * id, a label, or an instant stored by the source. Nothing relative to "now"
 * (no durations, no countdowns) is ever written, and the order is fully
 * deterministic, so two reads with no change in between produce the same
 * bytes.
 *
 * Classification contract: an entry with a precise `target` or an `until`
 * deadline is enough for the status classifier to call an idle session
 * "waiting"; a broad entry (a follow on every session, a cwd prefix, a task
 * board) carries neither, so it stays listed for display without changing
 * the state. A follow's or watch's expiry is a backstop TTL, not a wake-up,
 * so it is only reported as `until` on entries that already name a target.
 */

import type { SessionWaitRef } from "./status.js"

export type { SessionWaitRef }

/** Maximum entries stamped on a descriptor; the rest are counted in
 *  `waitingOnMore`. */
export const WAITING_ON_CAP = 8

// ── Source shapes (structural, so a store record fits without a cast) ──

/** A session follow: `follower` is woken by events on the selected sessions. */
export interface WaitingOnFollowSource {
  id: string
  follower: string
  createdAt?: string
  expiresAt?: string
  selector: {
    sessionIds?: readonly string[]
    all?: boolean
    cwdPrefix?: string
    boardId?: string
  }
}

/** A watch routed to a session: an external event source (a pull request, a
 *  CI run, another session) that wakes `sessionId` when it fires. */
export interface WaitingOnWatchSource {
  id: string
  /** The session the watch delivers to. */
  sessionId: string
  createdAt?: string
  expiresAt?: string
  /** What is watched. A `url` target links outside; a `session` target names
   *  another session. An empty list (a wildcard subject) makes a broad entry. */
  targets: ReadonlyArray<{ type: "url" | "session"; id: string; url?: string; label?: string }>
  /** Some subject is a wildcard: also list one broad entry, next to any
   *  precise targets. */
  broad?: boolean
}

/** An active scheduled job whose action prompts a session. */
export interface WaitingOnScheduleSource {
  id: string
  label?: string
  /** The session prompted, when the job names one. */
  sessionId?: string
  /** An agent label resolved against the live sessions at read time, best
   *  effort (the job itself resolves it at fire time). */
  agent?: string
  createdAt?: string
  nextRunAt?: string
}

/** An approval record (only `pending`, unexpired, session-requested ones
 *  count). */
export interface WaitingOnApprovalSource {
  id: string
  title?: string
  status: string
  requestedBy: { sessionId: string } | { operator: true } | { appDevice: { appId: string; deviceId: string } }
  requestedAt?: string
  expiresAt?: string
}

/** An open tool job (a detached tool call still running) that will report to
 *  `callerSessionId` when it settles. */
export interface WaitingOnToolJobSource {
  id: string
  callerSessionId: string
  label: string
  /** ISO 8601, when the job was detached. */
  since: string
}

/** Injected providers, all optional. Each is called at most once per
 *  {@link buildWaitingOnIndex} call. */
export interface WaitingOnSources {
  listFollows?: () => Iterable<WaitingOnFollowSource>
  listWatches?: () => Iterable<WaitingOnWatchSource>
  listScheduledPrompts?: () => Iterable<WaitingOnScheduleSource>
  listHeldApprovals?: () => Iterable<WaitingOnApprovalSource>
  /** Open tool jobs. Receives the known sessions (the registry cannot list
   *  every open job across callers, only per caller). */
  listToolJobs?: (sessions: Iterable<WaitingOnSessionInfo>) => Iterable<WaitingOnToolJobSource>
}

/** The slice of a session row the index reads to name sessions and resolve
 *  agent labels. A descriptor satisfies it. */
export interface WaitingOnSessionInfo {
  id: string
  label?: string
  operatorLabel?: string
  status?: string
  startedAt?: string
  archived?: boolean
}

export interface WaitingOnContext {
  /** Every known session, for names and agent-label resolution. */
  sessions?: Iterable<WaitingOnSessionInfo>
  /** Epoch ms, for approval expiry. Defaults to `Date.now()`. */
  now?: number
  /** Index only what would wake THIS session (a one-row read such as the
   *  registry's `get()`). Sources aimed at other sessions are skipped before
   *  anything is named or resolved, so a one-row read no longer pays for the
   *  whole registry. The entries kept for `only` are the same as in a full
   *  index. */
  only?: string
  /** Direct lookup by id, when the caller has one: names a session without
   *  building a map of every session first. */
  sessionById?: (id: string) => WaitingOnSessionInfo | undefined
}

export type WaitingOnIndex = ReadonlyMap<string, readonly SessionWaitRef[]>

// ── Index over cross-session sources ──────────────────────────────────

const iso = (v: string | undefined): string | undefined =>
  v !== undefined && Number.isFinite(Date.parse(v)) ? v : undefined

/** Group every cross-session source by the session it would wake. */
export function buildWaitingOnIndex(sources: WaitingOnSources, ctx: WaitingOnContext = {}): Map<string, SessionWaitRef[]> {
  const out = new Map<string, SessionWaitRef[]>()
  const only = ctx.only
  /** False for a session a one-row read (`ctx.only`) does not cover. */
  const wants = (sessionId: string): boolean => only === undefined || sessionId === only
  const push = (sessionId: string, ref: SessionWaitRef): void => {
    if (!wants(sessionId)) return
    const list = out.get(sessionId)
    if (list) list.push(ref)
    else out.set(sessionId, [ref])
  }

  // Built on first use only: a one-row read whose session nothing targets
  // never walks the registry.
  let infoMap: Map<string, WaitingOnSessionInfo> | undefined
  const infoById = (): Map<string, WaitingOnSessionInfo> => {
    if (!infoMap) {
      infoMap = new Map()
      for (const s of ctx.sessions ?? []) infoMap.set(s.id, s)
    }
    return infoMap
  }
  const infoOf = (id: string): WaitingOnSessionInfo | undefined =>
    ctx.sessionById ? ctx.sessionById(id) : infoById().get(id)
  const sessionLabel = (id: string): string => {
    const info = infoOf(id)
    return info?.label?.trim() || info?.operatorLabel?.trim() || id
  }

  if (sources.listFollows) {
    for (const f of sources.listFollows()) {
      if (!wants(f.follower)) continue
      const since = iso(f.createdAt)
      const until = iso(f.expiresAt)
      const ids = f.selector.sessionIds ?? []
      for (const id of ids) {
        push(f.follower, {
          kind: "follow",
          target: { type: "session", id },
          label: `Session ${sessionLabel(id)}`,
          ...(since ? { since } : {}),
          ...(until ? { until } : {}),
        })
      }
      const broad = f.selector.all
        ? "All sessions"
        : f.selector.cwdPrefix
          ? `Sessions under ${f.selector.cwdPrefix}`
          : f.selector.boardId
            ? `Task board ${f.selector.boardId}`
            : undefined
      if (broad) push(f.follower, { kind: "follow", label: broad, ...(since ? { since } : {}) })
    }
  }

  if (sources.listWatches) {
    for (const w of sources.listWatches()) {
      if (!wants(w.sessionId)) continue
      const since = iso(w.createdAt)
      const until = iso(w.expiresAt)
      if (w.targets.length === 0 || w.broad) {
        push(w.sessionId, { kind: "watch", label: "External events", ...(since ? { since } : {}) })
      }
      for (const t of w.targets) {
        const label =
          t.label ?? (t.type === "session" ? `Session ${sessionLabel(t.id)}` : t.id)
        push(w.sessionId, {
          kind: "watch",
          target: { type: t.type, id: t.id, ...(t.url ? { url: t.url } : {}) },
          label,
          ...(since ? { since } : {}),
          ...(until ? { until } : {}),
        })
      }
    }
  }

  if (sources.listScheduledPrompts) {
    let byAgent: Map<string, string> | undefined
    // A one-row read resolves an agent label only when it could name `only`.
    let onlyKeys: Set<string> | undefined
    const couldName = (key: string): boolean => {
      if (only === undefined) return true
      if (!onlyKeys) {
        const info = infoOf(only)
        onlyKeys = new Set([info?.label, info?.operatorLabel].flatMap(v => (v?.trim() ? [v.trim().toLowerCase()] : [])))
      }
      return onlyKeys.has(key)
    }
    const resolveAgent = (agent: string): string | undefined => {
      const key = agent.trim().toLowerCase()
      if (!couldName(key)) return undefined
      if (!byAgent) byAgent = agentLabelIndex(infoById().values())
      return byAgent.get(key)
    }
    for (const j of sources.listScheduledPrompts()) {
      const sessionId = j.sessionId ?? (j.agent ? resolveAgent(j.agent) : undefined)
      if (!sessionId || !wants(sessionId)) continue
      const since = iso(j.createdAt)
      const until = iso(j.nextRunAt)
      push(sessionId, {
        kind: "schedule",
        target: { type: "job", id: j.id },
        label: j.label?.trim() || `Scheduled prompt ${j.id}`,
        ...(since ? { since } : {}),
        ...(until ? { until } : {}),
      })
    }
  }

  if (sources.listHeldApprovals) {
    const nowMs = ctx.now ?? Date.now()
    for (const a of sources.listHeldApprovals()) {
      if (a.status !== "pending") continue
      if (!("sessionId" in a.requestedBy) || !wants(a.requestedBy.sessionId)) continue
      const exp = a.expiresAt === undefined ? undefined : Date.parse(a.expiresAt)
      if (exp !== undefined && Number.isFinite(exp) && exp <= nowMs) continue
      const since = iso(a.requestedAt)
      const until = iso(a.expiresAt)
      push(a.requestedBy.sessionId, {
        kind: "approval",
        target: { type: "approval", id: a.id },
        label: a.title?.trim() || `Approval ${a.id}`,
        ...(since ? { since } : {}),
        ...(until ? { until } : {}),
      })
    }
  }

  if (sources.listToolJobs) {
    // A one-row read asks for that session's jobs only.
    const callers = only === undefined ? infoById().values() : [infoOf(only) ?? { id: only }]
    for (const j of sources.listToolJobs(callers)) {
      const since = iso(j.since)
      push(j.callerSessionId, {
        kind: "tool-job",
        target: { type: "job", id: j.id },
        label: j.label,
        ...(since ? { since } : {}),
      })
    }
  }

  return out
}

/** The fields of a row {@link busyDescendants} reads. A descriptor satisfies it. */
export interface BusyDescendantRow {
  id: string
  parentSessionId?: string
  busy?: boolean
  status?: string
}

/**
 * Subtree rollup (#session-visibility): for each session, the descendants
 * (via `parentSessionId`) that are mid-turn right now. Walks each busy row's
 * ancestor chain and credits each ancestor, O(n * depth) with a per-walk cycle
 * guard. A descendant counts only while busy AND alive, so a stale busy flag
 * on a killed child doesn't make a parent look like it's still delegating.
 * `only` keeps the entry of that one session (a one-row read): nothing else
 * is collected and a walk stops once it credits `only`. It still reads each
 * row's busy flag once (linear, no copy, no map) and walks the busy rows'
 * chains; answering without that scan would need a maintained child index.
 */
export function busyDescendants(
  rows: Iterable<BusyDescendantRow>,
  parentOf: (id: string) => string | undefined,
  only?: string,
): Map<string, string[]> {
  const busy = new Map<string, string[]>()
  for (const d of rows) {
    const midTurn = d.busy === true && (d.status === "running" || d.status === "starting")
    if (!midTurn) continue
    const seen = new Set<string>([d.id])
    let pid = d.parentSessionId
    while (pid && !seen.has(pid)) {
      seen.add(pid)
      if (only === undefined || pid === only) {
        const list = busy.get(pid)
        if (list) list.push(d.id)
        else busy.set(pid, [d.id])
        if (pid === only) break
      }
      pid = parentOf(pid)
    }
  }
  return busy
}

/** Agent label (lowercased) to the session a prompt would most likely reach:
 *  the newest live one carrying it, else the newest unarchived one. Mirrors
 *  the scheduler's fire-time rule closely enough for display. */
function agentLabelIndex(sessions: Iterable<WaitingOnSessionInfo>): Map<string, string> {
  const live = new Map<string, WaitingOnSessionInfo>()
  const any = new Map<string, WaitingOnSessionInfo>()
  const newer = (a: WaitingOnSessionInfo, b: WaitingOnSessionInfo | undefined): boolean =>
    !b || (a.startedAt ?? "") > (b.startedAt ?? "") || ((a.startedAt ?? "") === (b.startedAt ?? "") && a.id > b.id)
  for (const s of sessions) {
    const isLive = s.status === "running" || s.status === "starting"
    for (const raw of [s.label, s.operatorLabel]) {
      const key = raw?.trim().toLowerCase()
      if (!key) continue
      if (isLive && newer(s, live.get(key))) live.set(key, s)
      if (!s.archived && newer(s, any.get(key))) any.set(key, s)
    }
  }
  const out = new Map<string, string>()
  for (const [k, v] of any) out.set(k, v.id)
  for (const [k, v] of live) out.set(k, v.id)
  return out
}

// ── Per-row sources ───────────────────────────────────────────────────

/** The fields of one row {@link rowWaitRefs} reads. A descriptor satisfies it. */
export interface WaitingOnRowInput {
  status?: string
  backgroundTasks?: ReadonlyArray<{
    taskId: string
    status?: string
    description?: string
    taskKind?: string
    startedAt?: string
  }>
  watcherDetails?: ReadonlyArray<{ watcherSessionId?: string; watcherLabel?: string; since?: string }>
  blockedOn?: string
  nextRestartAt?: string
  nextTurnRetryAt?: string
}

/** Entries derivable from the row itself, plus the busy descendants the
 *  registry already computed for `childrenBusy` (`busyDescendants`, with the
 *  label to show for each). */
export function rowWaitRefs(
  row: WaitingOnRowInput,
  busyDescendants: ReadonlyArray<{ id: string; label?: string }> = [],
): SessionWaitRef[] {
  const out: SessionWaitRef[] = []
  for (const d of busyDescendants) {
    out.push({ kind: "subagent", target: { type: "session", id: d.id }, label: `Sub-agent ${d.label?.trim() || d.id}` })
  }
  for (const t of row.backgroundTasks ?? []) {
    if (t.status !== undefined && t.status !== "running" && t.status !== "paused") continue
    const since = iso(t.startedAt)
    out.push({
      kind: "background-task",
      target: { type: "task", id: t.taskId },
      label: t.description?.trim() || t.taskKind?.trim() || `Background task ${t.taskId}`,
      ...(since ? { since } : {}),
    })
  }
  if (row.blockedOn === "inbox") out.push({ kind: "inbox", label: "Incoming messages" })
  const restartAt = iso(row.nextRestartAt)
  if (restartAt) out.push({ kind: "restart", label: "Scheduled restart", until: restartAt })
  const retryAt = iso(row.nextTurnRetryAt)
  if (retryAt) out.push({ kind: "restart", label: "Scheduled turn retry", until: retryAt })
  for (const w of row.watcherDetails ?? []) {
    const since = iso(w.since)
    out.push({
      kind: "supervisor",
      ...(w.watcherSessionId ? { target: { type: "session" as const, id: w.watcherSessionId } } : {}),
      label: `Watched by ${w.watcherLabel?.trim() || w.watcherSessionId || "a supervisor"}`,
      ...(since ? { since } : {}),
    })
  }
  return out
}

// ── Merge, order, cap ─────────────────────────────────────────────────

/** Display order: what a reader most likely acts on first. */
const KIND_ORDER: Readonly<Record<SessionWaitRef["kind"], number>> = {
  approval: 0,
  subagent: 1,
  "background-task": 2,
  watch: 3,
  schedule: 4,
  restart: 5,
  follow: 6,
  inbox: 7,
  supervisor: 8,
  "tool-job": 9,
}

const precise = (r: SessionWaitRef): boolean => r.target !== undefined || r.until !== undefined

/** Total, deterministic order: kind, precise before broad, `since`, then the
 *  target and label as tie-breakers. */
export function compareWaitRefs(a: SessionWaitRef, b: SessionWaitRef): number {
  return (
    KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
    Number(precise(b)) - Number(precise(a)) ||
    (a.since ?? "").localeCompare(b.since ?? "") ||
    (a.until ?? "").localeCompare(b.until ?? "") ||
    (a.target?.type ?? "").localeCompare(b.target?.type ?? "") ||
    (a.target?.id ?? "").localeCompare(b.target?.id ?? "") ||
    (a.label ?? "").localeCompare(b.label ?? "")
  )
}

/** Merge the index entries and the row entries for one session, sort them
 *  and cap the list. `waitingOn` is undefined when there is nothing;
 *  `more` counts what the cap dropped. */
export function finalizeWaitingOn(
  indexed: readonly SessionWaitRef[] | undefined,
  row: readonly SessionWaitRef[],
  cap: number = WAITING_ON_CAP,
): { waitingOn?: SessionWaitRef[]; more: number } {
  const all = [...(indexed ?? []), ...row]
  if (all.length === 0) return { more: 0 }
  all.sort(compareWaitRefs)
  return { waitingOn: all.slice(0, cap), more: Math.max(0, all.length - cap) }
}
