/**
 * The one session-status classifier: a PURE module that maps a session
 * descriptor (or any structural subset of it) onto a fine-grained status, and
 * folds that status onto the coarser axes every surface renders (a four-state
 * presence, a list section) and the counts a header shows.
 *
 * It is pure on purpose. It imports nothing from config, the sessions
 * registry (types only), the outcome module, or any `node:` builtin, and the
 * package builds it as its own entry (`splitting: false`), so the emitted
 * `dist/session-status.mjs` is safe to import from a browser. A test reads
 * that built file and fails on any Node builtin import.
 *
 * Time never comes from a timer: the caller passes `now` (and the grace
 * window), so classification is a function of its arguments and a repainting UI
 * or a test controls the clock. Nothing is stored between calls; the grace
 * window is measured from `lastActivityAt`, so a new event resets it by moving
 * the anchor.
 *
 * Fine statuses, most prominent first (the first matching rule wins):
 *
 *   failed          terminal error, non-zero exit, or a "running" row whose
 *                   process is gone (unless an operator resolved it as done)
 *   stopped         killed mid-turn, or killed before any turn finished
 *   done            clean end, killed after a finished turn, or resolved done
 *   awaiting        a held permission, or awaitingInput carrying a question
 *   stalled         the daemon flagged a silent turn, or (older daemons) busy
 *                   and silent past the stall threshold with nothing pending
 *   starting        the process is coming up
 *   working         a turn is in flight (blockedOn qualifies what it waits on)
 *   errored-turn    the adapter's own last turn failed in-band
 *   working         ...also while still inside the grace window
 *   delegating      idle itself, but sub-agents are mid-turn
 *   waiting-passive idle, but a wake-up is pending (waitingOn / live bg tasks)
 *   bg-unwatched    background tool starts pending with no wake-up path
 *   idle-awaiting   awaitingInput flagged with no question to answer
 *   parked          idle, and a supervisor is waiting on it
 *   idle            the rest
 *
 * Counting rules (see `countSessions`): the unit is the session, every
 * session counts once in its own state (children included, never in their
 * parent's), and the set counted is the one the caller passes in. Two views
 * that filter differently (archived rows, lineage collapsing, kind) can
 * legitimately show different totals; this module aligns the rule, not the
 * scope. "Older" style groupings are display concerns, not states: use
 * `isOlderThan` and keep the counts as they are.
 */

/** Env override for the grace window (seconds). Highest-priority source,
 *  ahead of the `sessions.attentionDelaySec` config field. The resolver
 *  itself lives in `session-presence.ts` (it reads config). */
export const ATTENTION_DELAY_ENV = "AGENTPROTO_SESSIONS_ATTENTION_DELAY_SEC"

/** The default grace window (seconds) when nothing is configured. */
export const DEFAULT_ATTENTION_DELAY_SEC = 60

/** How long a busy session may stay silent before the fallback stall rule
 *  (used when the daemon did not stamp `stalledSinceMs`) flags it. Generous on
 *  purpose: a single slow tool call legitimately goes quiet for minutes. */
export const STALL_AFTER_MS = 10 * 60_000

/** The four presence states. `running` and `tending` are peers at the top
 *  (both mean "in motion, leave alone"); `attention` says "a human should
 *  look"; `quiet` needs nothing. */
export type SessionPresence = "running" | "tending" | "attention" | "quiet"

/** The list sections a surface can group rows into, in display priority. */
export type SessionSection =
  | "needs-you"
  | "running"
  | "waiting"
  | "attention"
  | "failed"
  | "quiet"
  | "earlier"

/** Every section, in display priority order. */
export const SESSION_SECTION_ORDER: readonly SessionSection[] = [
  "needs-you",
  "running",
  "waiting",
  "attention",
  "failed",
  "quiet",
  "earlier",
]

/** The fine statuses, in rule precedence order. */
export type SessionFineStatus =
  | "failed"
  | "stopped"
  | "done"
  | "awaiting"
  | "stalled"
  | "starting"
  | "working"
  | "errored-turn"
  | "delegating"
  | "waiting-passive"
  | "bg-unwatched"
  | "idle-awaiting"
  | "parked"
  | "idle"

/** Something a session is passively waiting on. Filled by the daemon; the
 *  classifier only reads it. */
export interface SessionWaitRef {
  kind:
    | "subagent"
    | "background-task"
    | "follow"
    | "watch"
    | "schedule"
    | "approval"
    | "inbox"
    | "restart"
    | "supervisor"
    | "tool-job"
  /** A navigable target, when there is one. */
  target?: { type: "session" | "url" | "task" | "job" | "approval"; id: string; url?: string }
  /** Short label ready to display. */
  label?: string
  /** ISO 8601, when the wait began. */
  since?: string
  /** ISO 8601, the next known deadline (next fire, expiry). */
  until?: string
}

/**
 * Structural input for the presence axis: the subset of a session descriptor
 * (runtime) or client row (other packages) the classifier reads. Every field is
 * optional so differently shaped descriptors satisfy it without a cast.
 */
export interface SessionPresenceInput {
  status?: string
  /** A turn is actually in flight right now. */
  busy?: boolean
  /** Sub-agents (children and deeper) currently mid-turn. */
  childrenBusy?: number
  /** Background tool starts from the last turn with no wake-up path. */
  pendingBgTasks?: number
  /** Blocked on the human for a reply. */
  awaitingInput?: boolean
  /** Blocked on the human for a permission decision. */
  awaitingPermission?: boolean
  /** ISO 8601 of the last observed activity; anchors the grace window. Falls
   *  back to `lastOutputAt`. */
  lastActivityAt?: string
  lastOutputAt?: string
  /** The adapter's own last turn failed in-band. */
  lastTurnErroredAt?: string
  /** How the session ended, when it has. */
  exitCode?: number
  /** The recorded outcome (full or compact projection), consulted for the
   *  terminal branch: a resolution declaring the work COMPLETE
   *  (`isOutcomeCompleted`) reads done, however badly the process died. */
  outcome?: { verdict?: string; termination?: { reason?: string } }
}

/** Everything the fine classifier reads: a superset of
 *  {@link SessionPresenceInput}. */
export interface SessionStatusInput extends SessionPresenceInput {
  /** A question derived from the session's last output. Only its presence
   *  matters here. */
  awaitingQuestion?: unknown
  /** What the in-flight turn is blocked on (`subagent`, `command`, `inbox`). */
  blockedOn?: string
  /** Epoch ms the daemon's stall watchdog flagged the turn silent. */
  stalledSinceMs?: number
  /** The agent's real background tasks (live ones count while `status` is
   *  `running` or `paused`). */
  backgroundTasks?: ReadonlyArray<{ status?: string }>
  /** Count of supervisors waiting on this session. */
  watchers?: number
  /** Passive waits the daemon knows about. Entries with a precise target or a
   *  deadline classify an idle session as waiting; broad ones do not. */
  waitingOn?: ReadonlyArray<SessionWaitRef>
  /** Whether the OS process is alive (`false` on a `running` row is a crash). */
  processAlive?: boolean
  /** A turn was in flight the instant the session was killed. */
  killedMidTurn?: boolean
  /** Count of fully completed turns. */
  turnsCompleted?: number
}

export interface PresenceOptions {
  /** Epoch ms serving as "now". Defaults to `Date.now()`. */
  now?: number
  /** The grace window in seconds. Defaults to
   *  {@link DEFAULT_ATTENTION_DELAY_SEC}. */
  attentionDelaySec?: number
  /** Silence threshold for the fallback stall rule. Defaults to
   *  {@link STALL_AFTER_MS}. */
  stallAfterMs?: number
}

const TERMINAL_STATUSES = new Set(["exited", "killed", "error"])

/** True when a recorded outcome DECLARES the session's work complete: the
 *  operator's "this was fine" resolution, which outranks the raw termination
 *  in every badge. Two shapes carry it: `verdict: "done"` (a mark-completed,
 *  wrap-up or manual stop), and `termination.reason: "operator-completed"`
 *  (relabelling an already-ended row). Accepts the compact list projection (no
 *  `termination`, only the verdict) as well as the full record. */
export function isOutcomeCompleted(
  o: { verdict?: string; termination?: { reason?: string } } | undefined,
): boolean {
  if (!o) return false
  if (o.verdict === "done") return true
  return o.termination?.reason === "operator-completed"
}

/** Whether the session's most recent activity sits within the grace window of
 *  `now`, i.e. it is still "just did something". `lastActivityAt` resets on ANY
 *  event; `lastOutputAt` is the fallback for a descriptor predating it. */
export function inAttentionGrace(
  s: Pick<SessionPresenceInput, "lastActivityAt" | "lastOutputAt">,
  opts?: PresenceOptions,
): boolean {
  const delaySec = opts?.attentionDelaySec ?? DEFAULT_ATTENTION_DELAY_SEC
  if (delaySec <= 0) return false
  const now = opts?.now ?? Date.now()
  const iso = s.lastActivityAt ?? s.lastOutputAt
  if (!iso) return false
  const at = Date.parse(iso)
  if (Number.isNaN(at)) return false
  return now - at < delaySec * 1000
}

/** True when the session has been silent past the threshold while a turn is
 *  in flight, with nothing legitimately pending (`blockedOn` unset). Only used
 *  when the daemon did not stamp `stalledSinceMs`. */
function silentTooLong(s: SessionStatusInput, opts?: PresenceOptions): boolean {
  if (s.busy !== true || s.blockedOn) return false
  const iso = s.lastActivityAt ?? s.lastOutputAt
  if (!iso) return false
  const last = Date.parse(iso)
  if (Number.isNaN(last)) return false
  const now = opts?.now ?? Date.now()
  return now - last > (opts?.stallAfterMs ?? STALL_AFTER_MS)
}

/** Live background tasks: the agent's real, still-running set. */
function hasLiveBackgroundTasks(s: SessionStatusInput): boolean {
  return (s.backgroundTasks ?? []).some(t => t.status === undefined || t.status === "running" || t.status === "paused")
}

/** A wait entry that justifies calling an idle session "waiting": it names a
 *  precise target or carries a deadline. Broad selectors (neither) stay
 *  listed for display without changing the state. A `supervisor` entry runs
 *  the other way (someone waits on THIS session), which is `parked`, not
 *  waiting. */
export function passiveWaitOf(s: Pick<SessionStatusInput, "waitingOn">): SessionWaitRef | undefined {
  return (s.waitingOn ?? []).find(
    w => w.kind !== "supervisor" && (w.target !== undefined || w.until !== undefined),
  )
}

/** A killed row reads `done` only when it had finished a turn and was not cut
 *  off mid-turn; otherwise there is no completed work to call done. */
function killedFineStatus(s: SessionStatusInput): "done" | "stopped" {
  const finishedBeforeKill =
    s.killedMidTurn !== true && typeof s.turnsCompleted === "number" && s.turnsCompleted > 0
  return finishedBeforeKill ? "done" : "stopped"
}

/** Whether the row ended (or crashed) badly: `status:"error"`, or a clean-looking
 *  `exited` with a positive exit code. A non-zero code on a `killed` row is how
 *  SIGTERM reads, so it never counts. */
function endedBadly(s: SessionStatusInput): boolean {
  if (s.status === "error") return true
  return s.status === "exited" && typeof s.exitCode === "number" && s.exitCode > 0
}

/** Classify a session onto the fine status axis. See the module header for
 *  the precedence. */
export function fineStatusFor(s: SessionStatusInput, opts?: PresenceOptions): SessionFineStatus {
  const terminal = TERMINAL_STATUSES.has(s.status ?? "")
  // A "running" row whose process is provably gone crashed without telling
  // anyone; it reads like a failed exit.
  const crashed = !terminal && s.status === "running" && s.processAlive === false
  if (terminal || crashed) {
    if (isOutcomeCompleted(s.outcome)) return "done"
    if (crashed || endedBadly(s)) return "failed"
    if (s.status === "killed") return killedFineStatus(s)
    return "done"
  }
  // Blocked on the human: a held permission always counts; a bare
  // `awaitingInput` only when there is a question to answer.
  if (s.awaitingPermission === true || (s.awaitingInput === true && s.awaitingQuestion)) {
    return "awaiting"
  }
  if (typeof s.stalledSinceMs === "number" || silentTooLong(s, opts)) return "stalled"
  if (s.status === "starting") return "starting"
  if (s.busy === true) return "working"
  if (s.lastTurnErroredAt) return "errored-turn"
  if (inAttentionGrace(s, opts)) return "working"
  if ((s.childrenBusy ?? 0) > 0) return "delegating"
  if (passiveWaitOf(s) !== undefined || hasLiveBackgroundTasks(s)) return "waiting-passive"
  if ((s.pendingBgTasks ?? 0) > 0) return "bg-unwatched"
  if (s.awaitingInput === true) return "idle-awaiting"
  if ((s.watchers ?? 0) > 0) return "parked"
  return "idle"
}

const PRESENCE_BY_FINE: Readonly<Record<SessionFineStatus, SessionPresence>> = {
  failed: "attention",
  stopped: "quiet",
  done: "quiet",
  awaiting: "attention",
  stalled: "attention",
  starting: "running",
  working: "running",
  "errored-turn": "attention",
  delegating: "tending",
  "waiting-passive": "tending",
  "bg-unwatched": "quiet",
  "idle-awaiting": "quiet",
  parked: "tending",
  idle: "quiet",
}

const SECTION_BY_FINE: Readonly<Record<SessionFineStatus, SessionSection>> = {
  failed: "failed",
  stopped: "earlier",
  done: "earlier",
  awaiting: "needs-you",
  stalled: "attention",
  starting: "running",
  working: "running",
  "errored-turn": "attention",
  delegating: "waiting",
  "waiting-passive": "waiting",
  "bg-unwatched": "quiet",
  "idle-awaiting": "quiet",
  parked: "waiting",
  idle: "quiet",
}

/** Fold a fine status onto the four-state presence axis. */
export function presenceOf(fine: SessionFineStatus): SessionPresence {
  return PRESENCE_BY_FINE[fine]
}

/** Fold a fine status into its list section. */
export function sectionOf(fine: SessionFineStatus): SessionSection {
  return SECTION_BY_FINE[fine]
}

/** Classify a session onto the four-state presence axis: the composition of
 *  {@link fineStatusFor} and {@link presenceOf}. */
export function presenceFor(s: SessionStatusInput, opts?: PresenceOptions): SessionPresence {
  return presenceOf(fineStatusFor(s, opts))
}

/** Busiest-first rank, used to roll a collapsed parent up to the busiest state
 *  in its subtree and to sort within a section. */
export const FINE_STATUS_RANK: Readonly<Record<SessionFineStatus, number>> = {
  working: 10,
  starting: 9,
  delegating: 8,
  "waiting-passive": 8,
  awaiting: 7,
  "idle-awaiting": 7,
  stalled: 6,
  "errored-turn": 6,
  "bg-unwatched": 5,
  parked: 4,
  idle: 3,
  failed: 2,
  stopped: 1,
  done: 0,
}

/** The busier of two fine statuses (ties keep the first). */
export function busierFineStatus(a: SessionFineStatus, b: SessionFineStatus): SessionFineStatus {
  return FINE_STATUS_RANK[b] > FINE_STATUS_RANK[a] ? b : a
}

/** Whether the session's last activity is older than `ms` before `now`. An
 *  absent or unparseable timestamp is not older (nothing to measure). */
export function isOlderThan(
  s: Pick<SessionPresenceInput, "lastActivityAt" | "lastOutputAt">,
  ms: number,
  now: number = Date.now(),
): boolean {
  const iso = s.lastActivityAt ?? s.lastOutputAt
  if (!iso) return false
  const at = Date.parse(iso)
  if (Number.isNaN(at)) return false
  return now - at > ms
}

/** A row of a session list that knows its place in the family tree. */
export interface SessionTreeRow extends SessionStatusInput {
  id: string
  parentSessionId?: string
}

/**
 * Per-ancestor count of descendants currently mid-turn (`busy` and
 * `running|starting`), for a client that holds the whole list and cannot rely
 * on the server's `childrenBusy`. A pure copy of the registry's rule: every
 * mid-turn row adds one to each of its ancestors, cycle-safe.
 */
export function deriveChildrenBusy(rows: ReadonlyArray<SessionTreeRow>): Map<string, number> {
  const parentOf = new Map<string, string | undefined>(rows.map(r => [r.id, r.parentSessionId]))
  const counts = new Map<string, number>()
  for (const r of rows) {
    const midTurn = r.busy === true && (r.status === "running" || r.status === "starting")
    if (!midTurn) continue
    const seen = new Set<string>([r.id])
    let pid = r.parentSessionId
    while (pid && !seen.has(pid)) {
      seen.add(pid)
      counts.set(pid, (counts.get(pid) ?? 0) + 1)
      pid = parentOf.get(pid)
    }
  }
  return counts
}

export interface SessionCounts {
  byFine: Record<SessionFineStatus, number>
  byPresence: Record<SessionPresence, number>
  bySection: Record<SessionSection, number>
  /** Sessions that have not ended, whatever their state. */
  live: number
  total: number
}

function zeroed<K extends string>(keys: readonly K[]): Record<K, number> {
  const out = {} as Record<K, number>
  for (const k of keys) out[k] = 0
  return out
}

const ALL_FINE: readonly SessionFineStatus[] = Object.keys(PRESENCE_BY_FINE) as SessionFineStatus[]
const ALL_PRESENCE: readonly SessionPresence[] = ["running", "tending", "attention", "quiet"]

/**
 * Count a set of sessions. Every row counts once, in its own state: a parent
 * that delegates is `waiting`, its busy children are `running`, and neither
 * appears in the other's count. `live` is every row that has not ended (a crashed "running" row has). A row
 * without `childrenBusy` gets it derived from the other rows' parent links, so
 * a client holding the full list needs no server field.
 */
export function countSessions(
  rows: ReadonlyArray<SessionTreeRow>,
  opts?: PresenceOptions,
): SessionCounts {
  const derived = deriveChildrenBusy(rows)
  const byFine = zeroed(ALL_FINE)
  const byPresence = zeroed(ALL_PRESENCE)
  const bySection = zeroed(SESSION_SECTION_ORDER)
  let live = 0
  for (const row of rows) {
    const input: SessionTreeRow =
      row.childrenBusy === undefined ? { ...row, childrenBusy: derived.get(row.id) ?? 0 } : row
    const fine = fineStatusFor(input, opts)
    byFine[fine] += 1
    byPresence[presenceOf(fine)] += 1
    bySection[sectionOf(fine)] += 1
    if (fine !== "failed" && fine !== "stopped" && fine !== "done") live += 1
  }
  return { byFine, byPresence, bySection, live, total: rows.length }
}
