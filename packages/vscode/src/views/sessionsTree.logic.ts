/**
 * Pure sessions-tree mapping/grouping/sorting logic — NO vscode import.
 * sessionsTree.ts wraps these into vscode.TreeItem/ThemeIcon/MarkdownString
 * so the mapping rules stay unit-testable under plain vitest.
 */

import { isPendingSession } from "../services/pending.logic.js"
import {
  AWAITING_WITHOUT_QUESTION_TEXT,
  awaitingStatusFor,
  questionTooltipFor,
} from "../commands/answerSessionQuestion.logic.js"
import { sessionDisplayName } from "../client/sessionName.js"
import type { SessionDescriptor } from "../client/types.js"
import {
  DEFAULT_ATTENTION_DELAY_SEC,
  busierFineStatus,
  fineStatusFor,
  presenceOf,
  type SessionFineStatus,
  type SessionPresence,
  type SessionStatusInput,
} from "@agentproto/runtime/session-status"

export type SessionContextValue =
  | "session-pending"
  | "session-live"
  | "session-awaiting"
  | "session-awaiting-question"
  | "session-done"
  | "session-interrupted"

export interface SessionIcon {
  /** Codicon id (e.g. "play", "sync~spin") — no leading "$()". */
  id: string
  /** Semantic color hint for the icon, if any. */
  color?: "warning" | "error"
}

export interface TooltipField {
  label: string
  value: string
}

export interface SessionNode {
  session: SessionDescriptor
  children: SessionNode[]
}

export type TimeBucket = "recent" | "older"

/**
 * The rule drawn between the recent and the older session rows. Deliberately
 * NOT a group node: sessions stay at the top level, so there is nothing to
 * expand or collapse — this is one inert row that reads as a divider.
 */
export interface SeparatorNode {
  kind: "separator"
  /** Stable TreeItem id; the tree only ever holds one separator. */
  id: string
  /** Divider text, rendered dim — e.g. "──── older than 24h ────". */
  label: string
}

export type TreeNode = SeparatorNode | SessionNode

/**
 * Discriminates a divider row from a session row — shared with
 * sessionsGroups.logic.ts and sessionsTree.ts so both the grouping and the
 * tree-item mapping use the same check. Takes `unknown` (not TreeNode) so it
 * also narrows sessionsGroups.logic.ts's wider RootNode (TreeNode | GroupNode
 * | CtaNode) without a cast at every call site.
 */
export function isSeparatorNode(node: unknown): node is SeparatorNode {
  return (
    typeof node === "object" &&
    node !== null &&
    "kind" in node &&
    (node as { kind?: unknown }).kind === "separator"
  )
}

/** Description-string extras for the richer (post-filter) row rendering — see descriptionFor. */
export interface DescriptionContext {
  now?: number
  /** Direct children in the RENDERED tree — drives the "N subagents" suffix. */
  childCount?: number
}

/**
 * Leaf directory name of a session's worktree — what identifies a worktree to a
 * human (`sessions-tree-id-isolation`, a branch-shaped name), not the whole
 * path. Undefined when the session isn't inside a linked worktree. Mirrors the
 * CLI's `worktreeCell` (packages/cli sessions.ts), which shows the same
 * basename in its WORKTREE column. Handles both `/` and `\` separators and a
 * trailing slash so it's platform-agnostic without importing node:path (this
 * module stays vscode/node-free for the vitest suite).
 */
export function worktreeName(session: SessionDescriptor): string | undefined {
  const path = session.worktreePath
  if (!path) return undefined
  const trimmed = path.replace(/[/\\]+$/, "")
  const cut = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"))
  const leaf = cut >= 0 ? trimmed.slice(cut + 1) : trimmed
  return leaf || undefined
}

/** The git-fork glyph prefixing a worktree row — a plain unicode char, NOT a
 *  `$(codicon)`, because a TreeItem.description renders codicon markup
 *  literally. It's the visual tell that separates an isolated row from the
 *  bare-text "in-place". */
const WORKTREE_GLYPH = "⑂"

/**
 * A session's isolation posture as one compact row segment, REPLACING the
 * always-identical workspace name that used to sit here (redundant on every
 * row of the same monorepo). Two shapes:
 *   - in a worktree: `⑂ <leaf-name>` — which worktree, at a glance.
 *   - otherwise: `in-place` — spawned in the checkout itself.
 *
 * Absence of `worktreePath` is read as in-place: true for a plain checkout or
 * a non-repo dir (the common case), and — for the rare session persisted
 * before the runtime recorded the field — the honest best guess. The full
 * path + generation id live in the tooltip (`tooltipFieldsFor`).
 */
export function isolationLabelFor(session: SessionDescriptor): string {
  const name = worktreeName(session)
  return name ? `${WORKTREE_GLYPH} ${name}` : "in-place"
}

const TERMINAL_STATUSES = new Set<SessionDescriptor["status"]>(["exited", "killed", "error"])

export function isRunning(session: SessionDescriptor): boolean {
  return session.status === "running" || session.status === "starting"
}

export function isErrored(session: SessionDescriptor): boolean {
  return (
    session.status === "error" ||
    (typeof session.exitCode === "number" && session.exitCode > 0)
  )
}

/**
 * True when a recorded outcome DECLARES the session's work complete — the
 * operator's "this was fine" resolution, which outranks the raw termination
 * status in every badge derived here. Two shapes carry it
 * (`isOutcomeCompleted` in the runtime's `session-outcome.ts` is the
 * canonical cross-package form; this is the vscode-client mirror of it,
 * reading the mirrored `SessionDescriptor.outcome`):
 *   - `verdict: "done"` — stamped by `session_mark_completed` on a live OR
 *     already-terminal session (the latter is a pure resolution: the row is
 *     never revived and its cause of death is untouched);
 *   - `termination.reason: "operator-completed"` — the "Mark as completed"
 *     affordance relabelling an already-ended row.
 * Accepts the compact list projection too (no `termination` survives it —
 * only the verdict does), so list rows answer the same question the
 * transcript's outcome card does.
 */
export function isOutcomeCompleted(session: Pick<SessionDescriptor, "outcome">): boolean {
  const o = session.outcome
  if (!o) return false
  if (o.verdict === "done") return true
  return (o as { termination?: { reason?: string } }).termination?.reason === "operator-completed"
}

export function isAwaiting(session: SessionDescriptor): boolean {
  return Boolean(session.awaitingInput || session.awaitingPermission)
}

/**
 * A session flagged with `awaitingInput` but carrying no `awaitingQuestion`:
 * "blocked on the human" is technically true, but there is nothing to READ
 * (no question to answer), so the loud "?" glyph — whose only job is to get
 * the row answered — misfires. These rows present instead as calm parked
 * entries (quiet dot, "idle, waiting for next prompt" description lead).
 */
export function isIdleAwaiting(
  session: Pick<SessionDescriptor, "awaitingInput" | "awaitingQuestion" | "awaitingPermission">,
): boolean {
  return session.awaitingInput === true && !session.awaitingQuestion && !session.awaitingPermission
}

/** Item label. Thin alias over the shared `sessionDisplayName` (SPEC-3 FIX D):
 *  `user-renamed-label > title > spawn-label > <adapter · short-id>`. A `label`
 *  a human wrote via `session_rename` (flagged `renamedByUser`) wins; otherwise
 *  the `title` derived from the session's first prompt outranks a spawn slug;
 *  the fallback names it by adapter + short id rather than the raw argv
 *  `command`, which reads as noise in a tree row. */
export function labelFor(session: SessionDescriptor): string {
  return sessionDisplayName(session)
}

/**
 * Max width for the live activity line when it leads a tree-row description.
 * The daemon caps the stored text at 160, still too wide for a narrow sidebar
 * row where the isolation/time metadata has to fit after it — the untruncated
 * text stays in the tooltip (`tooltipFieldsFor`).
 */
export const ACTIVITY_ROW_MAX = 72

/**
 * The session's live activity line as one row segment, or undefined when there
 * is none to show. Reads the persisted heuristic `activitySummary.text` the
 * daemon regenerates on turn-end ("what this session is doing now"), truncated
 * to keep the row readable. Blank/whitespace text is treated as absent so an
 * empty summary never leads a row with a bare ellipsis.
 */
export function activityLineFor(session: SessionDescriptor): string | undefined {
  const text = session.activitySummary?.text?.trim()
  if (!text) return undefined
  return text.length > ACTIVITY_ROW_MAX ? `${text.slice(0, ACTIVITY_ROW_MAX - 1)}…` : text
}

/**
 * The awaiting-input lead segment for a tree row description: the question
 * text when the daemon derived one, the calm parked phrase when it framed
 * `awaitingInput` without a question, undefined otherwise. The full (and
 * even the truncated) question also reaches the tooltip — see
 * questionTooltipFor (answerSessionQuestion.logic.ts) — so the row stays
 * scannable and the tooltip stays complete.
 */
export function awaitingStatusLead(session: SessionDescriptor): string | undefined {
  if (session.awaitingInput !== true) return undefined
  const text = awaitingStatusFor(session)
  if (!text) return undefined
  if (text === AWAITING_WITHOUT_QUESTION_TEXT) return text
  return text.length > ACTIVITY_ROW_MAX ? `${text.slice(0, ACTIVITY_ROW_MAX - 1)}…` : text
}

/**
 * Item description.
 *  - Without ctx (default): `adapterSlug ?? kind` + model (if any) + status —
 *    byte-identical to the pre-filter behavior existing call sites depend on.
 *  - With ctx: `isolation · relative time`, omitting the time when `ctx.now` is
 *    absent (never a literal "undefined"). The lead segment is the session's
 *    isolation posture (`isolationLabelFor` — `⑂ <worktree>` or `in-place`),
 *    which REPLACED the workspace name that used to sit here: on a tree whose
 *    rows are almost all the same monorepo, the workspace was identical on
 *    every row (and, in grouped mode, already named by the group header),
 *    whereas which worktree a session runs in genuinely varies and is what a
 *    technical operator reads to tell isolated work from in-place work.
 *
 * Deliberately NOT the token counts. `+68694 -141` on every row is a raw
 * number nobody acts on — it can't be compared across sessions (different
 * models, different work) and it isn't a budget. Cost and context-fill are the
 * numbers with a decision attached, and they already live in the transcript
 * header; a tree row is for identifying a session, not auditing it. The
 * per-session totals remain in the tooltip for anyone who does want them.
 */
export function descriptionFor(session: SessionDescriptor, ctx?: DescriptionContext): string {
  if (!ctx) {
    const parts = [session.adapterSlug ?? session.kind]
    if (session.model) parts.push(session.model)
    parts.push(session.status)
    return parts.join(" · ")
  }
  const parts: string[] = []
  // An awaiting question LEADS the row ahead of the activity line — it's the
  // "why is this waiting on me" answer, and the exact thing the operator
  // needs to act on; everything after it (activity, isolation, time) is
  // context. When `awaitingInput` flagged but NO question was derived, the
  // calm parked phrase leads instead and the row reads as an ordinary quiet
  // session, not an alarm (isIdleAwaiting / iconForSession).
  const awaiting = awaitingStatusLead(session)
  if (awaiting) parts.push(awaiting)
  // The live activity line LEADS the row when present — it's the "what is this
  // doing now" answer a list glance is for, so it outranks the isolation/time
  // metadata behind it (which the tooltip also carries). Absent (no turn-end
  // yet, or a human-renamed session the daemon never regenerates) → the row
  // reads exactly as before.
  const activity = activityLineFor(session)
  if (activity) parts.push(activity)
  parts.push(isolationLabelFor(session))
  if (session.origin) parts.push(`via ${session.origin}`)
  if (typeof ctx.now === "number") parts.push(relativeTime(session.startedAt, ctx.now))
  // A spawner says so on its own row. Indentation already nests the children,
  // but indentation is invisible the moment the row is collapsed or its
  // children scroll past — and "this session spawned 3 agents" is the whole
  // reason to look at it. Counted from the rendered subtree rather than the
  // descriptor, so it can never claim children the tree isn't showing.
  if (ctx.childCount && ctx.childCount > 0) {
    parts.push(`${ctx.childCount} subagent${ctx.childCount === 1 ? "" : "s"}`)
  }
  // Parked with background tasks still outstanding — say so on the row, or
  // the session reads as quietly idle while its work sits unfinished.
  const bg = session.pendingBgTasks ?? 0
  if (bg > 0) parts.push(`${bg} bg task${bg === 1 ? "" : "s"} pending`)
  // Prompts waiting on this session's queue — the "N queued" badge. Folded
  // in near the end so it reads as an afterthought-stated status, not the
  // lead.
  const queued = session.queuedPrompts ?? 0
  if (queued > 0) parts.push(`⧉ ${queued} queued`)
  return parts.join(" · ")
}

/**
 * Fallback stall threshold, used ONLY when the daemon did not stamp
 * `stalledSinceMs` (an older daemon without the turn-liveness watchdog). A
 * busy session silent past it, with nothing legitimately pending (`blockedOn`
 * unset), is then treated as stalled. A daemon that flags stalls itself is
 * trusted instead: the watchdog already excludes turns that are legitimately
 * blocked on a sub-agent, a command or the inbox.
 */
export const STALL_AFTER_MS = 10 * 60_000

/**
 * How often the tree must repaint itself with no input from the daemon.
 *
 * Everything time-derived here — the relative timestamp in `descriptionFor`,
 * the recent/older split in `buildSessionRows`, the grace window and the
 * fallback stall rule of the shared classifier —
 * is a function of `now`, not of any event. The store only fires onDidChange
 * when a session actually CHANGED, so without a tick, a session that goes
 * quiet is exactly the session the tree never re-renders: stall detection,
 * whose entire trigger is silence, would surface only when some UNRELATED
 * session happened to emit an event. Self-defeating — and the reason the
 * view needed a manual refresh before it would tell the truth.
 *
 * 30s keeps the coarsest unit `formatDuration` prints honest and sits far
 * below STALL_AFTER_MS.
 */
export const TREE_REPAINT_INTERVAL_MS = 30_000

/** ms of silence for a busy session, or undefined when idle/terminal/unknown. */
export function silentForMs(session: SessionDescriptor, now: number): number | undefined {
  if (!session.busy || TERMINAL_STATUSES.has(session.status)) return undefined
  // lastActivityAt (any ACP traffic) is the truer liveness signal; lastOutputAt
  // (stdout/stderr) is the fallback for a descriptor predating it.
  const iso = session.lastActivityAt ?? session.lastOutputAt
  if (!iso) return undefined
  const last = Date.parse(iso)
  if (Number.isNaN(last)) return undefined
  return Math.max(0, now - last)
}

/**
 * The shared classifier's verdict for a session, with the client's `now`,
 * the configured grace window and the stall fallback threaded in. Every
 * surface (tree icon, activity, status bar, filter, rollup, webview row,
 * watched-session toasts) goes through this one call, so none can disagree.
 * `now` defaults to the wall clock.
 */
export function fineStatusOf(
  session: SessionStatusInput,
  now?: number,
  attentionDelaySec?: number,
): SessionFineStatus {
  return fineStatusFor(session, {
    now: now ?? Date.now(),
    attentionDelaySec: attentionDelaySec ?? DEFAULT_ATTENTION_DELAY_SEC,
    stallAfterMs: STALL_AFTER_MS,
  })
}

/** Whether the shared classifier calls this session stalled: the daemon flagged
 *  a silent turn (`stalledSinceMs`) or, for an older daemon, it is busy, silent
 *  past {@link STALL_AFTER_MS} and not legitimately blocked (`blockedOn`). */
export function isStalled(session: SessionStatusInput, now: number): boolean {
  return fineStatusOf(session, now) === "stalled"
}

/**
 * What a session IS, as one word — the single vocabulary the tree icons, the
 * status bar and the transcript chip all render.
 *
 * A session has two orthogonal axes and the UI kept rendering the wrong one.
 * `status` is LIFECYCLE ("is the process up?": starting/running/exited/…),
 * while what a person actually wants to know is ACTIVITY ("is it doing
 * anything, and does it need me?"). Reporting lifecycle where the reader
 * expects activity is what let the status bar say "9 running" about nine
 * agents that were parked doing nothing. This type is the activity axis;
 * `status` stays what it is, underneath.
 *
 * Ordered by urgency, because every consumer resolves the same way — the most
 * demanding true state wins:
 *   needs-you > stalled > parked-bg > working > waiting > idle > failed > stopped > done
 *
 * This is a PROJECTION of the shared classifier's fine status
 * (`fineStatusFor`, see {@link activityOfFine}): the vocabulary is coarser, the
 * decision is not made here. The webview rows read the fine status directly.
 */
export type SessionActivity =
  | "needs-you" // blocked ON THE HUMAN: a held permission, or awaitingInput carrying a question
  | "stalled" // mid-turn but flagged silent (the daemon's `stalledSinceMs`, or silence past STALL_AFTER_MS on an older daemon) OR idle after the adapter's own last turn reported failure (lastTurnErroredAt)
  | "parked-bg" // ended its turn with background tool starts still pending and no wake-up path: a silent dead end unless someone re-prompts
  | "working" // a turn is in flight, the process is coming up, or it just finished one (grace window)
  | "waiting" // idle itself but a wake-up is coming: sub-agents mid-turn, a live background task / precise passive wait, or a supervisor attached
  | "idle" // alive, no turn — parked, ready for a prompt (a bare awaitingInput with no question reads here too)
  | "failed" // ended badly: status "error", a non-zero exit it wasn't asked for, or a "running" row whose process is gone (unless a recorded outcome resolves it as completed)
  | "stopped" // killed while a turn was in flight, or before it ever finished one
  | "done" // ended cleanly on its own, OR killed only after its last turn finished

const ACTIVITY_BY_FINE: Readonly<Record<SessionFineStatus, SessionActivity>> = {
  failed: "failed",
  stopped: "stopped",
  done: "done",
  awaiting: "needs-you",
  stalled: "stalled",
  // A last-turn failure keeps the tree's long-standing "needs a look" read; the
  // webview row (which sees the fine status) labels it apart from a stall.
  "errored-turn": "stalled",
  // Coming up IS in motion — a booting adapter must not paint the resting dot.
  starting: "working",
  working: "working",
  delegating: "waiting",
  "waiting-passive": "waiting",
  parked: "waiting",
  "bg-unwatched": "parked-bg",
  // Flagged awaitingInput with no question: nothing to answer, so it reads as
  // the calm parked session it is.
  "idle-awaiting": "idle",
  idle: "idle",
}

/** Project a fine status onto the tree's activity vocabulary. */
export function activityOfFine(fine: SessionFineStatus): SessionActivity {
  return ACTIVITY_BY_FINE[fine]
}

/**
 * Classify a session onto the activity axis: the shared classifier's fine
 * status, projected. `now` defaults to the wall clock (and the grace window to
 * the shared 60 s); pass the caller's own so a repaint and a test control them.
 */
export function activityFor(
  session: SessionDescriptor,
  now?: number,
  attentionDelaySec?: number,
): SessionActivity {
  return activityOfFine(fineStatusOf(session, now, attentionDelaySec))
}

/** Coarse status buckets for the "group by status" view — the same taxonomy
 *  the status FILTER uses (sessionFilter.logic.ts), folded from the finer
 *  {@link SessionActivity}. `awaiting` first (most actionable), `done` last. */
export type StatusCategory = "awaiting" | "live" | "failed" | "stopped" | "done"

/** Display order for status groups — attention-first. */
export const STATUS_CATEGORY_ORDER: readonly StatusCategory[] = [
  "awaiting",
  "live",
  "failed",
  "stopped",
  "done",
]

const STATUS_CATEGORY_LABELS: Record<StatusCategory, string> = {
  awaiting: "Awaiting you",
  live: "Live",
  failed: "Failed",
  stopped: "Stopped",
  done: "Done",
}

export function statusCategoryLabel(category: StatusCategory): string {
  return STATUS_CATEGORY_LABELS[category]
}

/** Fold a session's fine-grained activity into its coarse status bucket. */
export function statusCategoryFor(session: SessionDescriptor, now?: number): StatusCategory {
  switch (activityFor(session, now)) {
    case "needs-you":
      return "awaiting"
    case "working":
    case "waiting":
    case "idle":
    case "stalled":
    case "parked-bg":
      return "live"
    case "failed":
      return "failed"
    case "stopped":
      return "stopped"
    case "done":
      return "done"
  }
}

/**
 * Icon per activity. The alphabet is deliberately small, and shaped so weight
 * carries meaning rather than decoration:
 *
 *   ● solid   = at rest        ○ spinning outline = in motion
 *   ✓ done    ⊘ stopped        ✗ failed
 *
 * Two of the old choices were actively misleading. `play` (▷) for an idle
 * session is an ACTION glyph used as a state — it reads "press me to run",
 * and it was the most common row on screen. `circle-slash` (⊘) for a clean
 * exit reads "forbidden": a session that did exactly its job got a
 * prohibition sign. ⊘ now means what it looks like — you stopped this.
 */
const ACTIVITY_ICONS: Record<SessionActivity, SessionIcon> = {
  "needs-you": { id: "question", color: "warning" },
  stalled: { id: "warning", color: "warning" },
  // Parked with background tasks still pending — a clock glyph in the warning
  // colour: time is passing and nobody will notice unless they look.
  "parked-bg": { id: "clock", color: "warning" },
  // The outline spinner, not `sync~spin`'s two chasing arrows: this is one
  // agent thinking, not two things being reconciled.
  working: { id: "loading~spin" },
  // Idle itself but a wake-up is coming (sub-agents, a pending wait, a
  // supervisor): the dashed circle, "present but not fully turned".
  waiting: { id: "circle-dashed" },
  // The at-rest default. Weight is the read-receipt — see IDLE_UNREAD_ICON and
  // iconFor: hollow is "parked, nothing new".
  idle: { id: "circle-outline" },
  failed: { id: "error", color: "error" },
  stopped: { id: "circle-slash" },
  done: { id: "check" },
}

/**
 * A parked session sitting on output nobody has read yet.
 *
 * Weight is the only difference from the read dot, and that's the point: both
 * rows mean "parked", so they must read as the same KIND of thing — a filled
 * glyph is louder without being a different alphabet. The tree used to paint
 * every idle session filled, which made the loudest mark on screen the one
 * carrying no information at all.
 */
const IDLE_UNREAD_ICON: SessionIcon = { id: "circle-filled" }

/**
 * Icon for a session's current activity.
 *
 * `unread` only reaches the idle dot — every other state already answers a more
 * urgent question than "is there something new here?", and a working session's
 * spinner would be a lie about novelty besides. Omitted (undefined) means "no
 * read-receipt available", which paints filled: see isUnread on why unknown
 * must not read as read.
 */
/** Map an already-resolved activity to its icon (the tail of {@link iconFor},
 *  factored out so the subtree rollup can reuse it). */
export function iconForActivity(activity: SessionActivity, unread?: boolean): SessionIcon {
  if (activity === "idle") return unread === false ? ACTIVITY_ICONS.idle : IDLE_UNREAD_ICON
  return ACTIVITY_ICONS[activity]
}

export function iconFor(session: SessionDescriptor, now?: number, unread?: boolean): SessionIcon {
  return iconForActivity(activityFor(session, now), unread)
}

/**
 * The four dashboard-presence states → codicons (the tree's list-level
 * presence vocabulary, a coarser read than `ACTIVITY_ICONS`).
 *
 *   ○ filled    = running   — turning, or just finished (still in the grace
 *                             window). Full circle, do not touch.
 *   ◌ dashed    = tending   — idle but busy THROUGH others (active sub-agents
 *                 half-      or background tasks still pending). There is no
 *                 fill       literal half-circle in the codicon set, so the
 *                             closest available is `circle-dashed` — a circle
 *                             that is only partially there, which reads
 *                             "present but not fully turned".
 *   ? amber     = attention  — something is waiting on the human. Amber.
 *   ○ outline   = quiet      — parked, nothing new. Grey.
 */
export function presenceIconFor(presence: SessionPresence): SessionIcon {
  switch (presence) {
    case "running":
      return { id: "circle-filled" }
    case "tending":
      return { id: "circle-dashed" }
    case "attention":
      return { id: "question", color: "warning" }
    case "quiet":
      return { id: "circle-outline" }
  }
}

/**
 * Icon for a fine status, the one mapping the tree rows and the subtree
 * rollup share with the webview's dot (both read `fineStatusFor`):
 *
 *   running / tending / quiet → the four-state presence glyphs, so a live row
 *     reads as a dashboard dot;
 *   terminal, awaiting, stalled and errored-turn → their richer activity icon
 *     (the presence axis folds those into one amber "?");
 *   bg-unwatched → the amber clock (D3: quiet, but with its own tell);
 *   idle-awaiting → the calm idle dot, weight carrying the read-receipt.
 */
export function iconForFine(fine: SessionFineStatus, unread?: boolean): SessionIcon {
  switch (fine) {
    case "failed":
    case "stopped":
    case "done":
    case "awaiting":
    case "stalled":
    case "errored-turn":
    case "bg-unwatched":
      return iconForActivity(activityOfFine(fine), unread)
    case "idle-awaiting":
      return iconForActivity("idle", unread)
    default:
      return presenceIconFor(presenceOf(fine))
  }
}

/**
 * Icon for a session row, from the SHARED classifier
 * (`fineStatusFor` in @agentproto/runtime/session-status — the same source the
 * CLI table, the status bar, the filter and the webview row render from).
 * `attentionDelaySec` is resolved by the caller and threaded in (defaulting to
 * the shared 60s); `now` defaults to the wall clock, and grace re-derives from
 * `lastActivityAt` each call.
 */
export function iconForSession(
  session: SessionDescriptor,
  now?: number,
  unread?: boolean,
  attentionDelaySec?: number,
): SessionIcon {
  return iconForFine(fineStatusOf(session, now, attentionDelaySec), unread)
}

/**
 * The busiest fine status across a node and its whole subtree, by the shared
 * `FINE_STATUS_RANK` (a turn in flight anywhere below outranks everything;
 * terminal states rank lowest). Gives a parent the state of its most-active
 * descendant, so a collapsed orchestrator doesn't read "idle" while its
 * children are mid-turn.
 */
export function subtreeBusiestFineStatus(
  node: SessionNode,
  now?: number,
  attentionDelaySec?: number,
): SessionFineStatus {
  let busiest = fineStatusOf(node.session, now, attentionDelaySec)
  for (const child of node.children) {
    busiest = busierFineStatus(busiest, subtreeBusiestFineStatus(child, now, attentionDelaySec))
  }
  return busiest
}

/** {@link subtreeBusiestFineStatus}, projected onto the activity vocabulary. */
export function subtreeBusiestActivity(
  node: SessionNode,
  now?: number,
  attentionDelaySec?: number,
): SessionActivity {
  return activityOfFine(subtreeBusiestFineStatus(node, now, attentionDelaySec))
}

/**
 * A `killed` agent-cli row that died because the DAEMON went away out from
 * under it (`endedReason === "daemon-restart"`) — not an operator kill, a
 * natural exit, or an error. Such a row is a "resumable ghost": its descriptor
 * and the provider-side conversation both survive on disk, and a single plain
 * prompt to the SAME session id transparently revives it in place — the
 * daemon's lazy resume-on-prompt path (#634 billing-auth re-resolution, #635
 * interrupted-turn contract). Same id, same history.
 *
 * This is categorically different from `session_restart` (canRestart), which
 * mints a brand-NEW id — the two must never be conflated. PTY rows are excluded
 * unconditionally: a raw screen/shell can't be reconstructed in place, so those
 * revive only through `session_restart`'s pty-native `claude --resume` (new id).
 *
 * `interrupted` (SessionDescriptor.interrupted, #635) is ORTHOGONAL to this: a
 * daemon-restart ghost that was idle at death is still resumable in place here,
 * it just lost no work. `interrupted` only says whether the resume will surface
 * a "previous turn was dropped" banner.
 */
export function isResumableInPlace(session: SessionDescriptor): boolean {
  return (
    session.kind === "agent-cli" &&
    session.pty !== true &&
    session.status === "killed" &&
    session.endedReason === "daemon-restart"
  )
}

/** contextValue for menu gating: session-pending / session-live / session-awaiting / session-awaiting-question / session-done / session-interrupted. */
export function contextValueFor(session: SessionDescriptor): SessionContextValue {
  // An optimistic row is not a session yet — it has no daemon-side id, so every
  // action on it (prompt, stop, restart) would 404. Its own contextValue means
  // the menus simply never offer them.
  if (isPendingSession(session)) return "session-pending"
  if (TERMINAL_STATUSES.has(session.status)) {
    // A daemon-restart ghost is terminal too, but it earns its OWN value so the
    // menus can offer resume-in-place (a plain prompt, same id) instead of only
    // new-id `session_restart`. Every other terminal row stays `session-done`.
    return isResumableInPlace(session) ? "session-interrupted" : "session-done"
  }
  // A session blocked on a real question carries an enumerated answer set the
  // inline "answer" button can act on — its own value so the button shows only
  // where an answer is one click away. An idle-awaiting row (awaiting input
  // with no question — nothing to answer yet) stays the plain awaiting value.
  if (isAwaiting(session)) {
    return session.awaitingQuestion ? "session-awaiting-question" : "session-awaiting"
  }
  return "session-live"
}

/**
 * The tree-item `contextValue` a session actually renders with — `session-*`
 * suffixed `-archived` when the row is archived. Archived rows only ever
 * reach the tree when the "show archived" toggle is on (the daemon's
 * default `list()` already excludes them), so in practice this only ever
 * produces `session-done-archived` (archiving is guarded to terminal-status
 * sessions). Every EXISTING `view/item/context` `when` clause in
 * package.json is written `viewItem =~ /^session-(…)(-continued)?(-archived)?$/`
 * so the suffix doesn't hide open-transcript/open-terminal/restart from an
 * archived (or continued) row — only `agentproto.archiveSession` (never
 * `-archived`) and `agentproto.unarchiveSession` (only `-archived`) care
 * about that distinction.
 *
 * A watched session additionally gets `-watched` appended (after any
 * `-archived`), so the view/item/context menu can offer Watch only on rows
 * that aren't watched yet and Unwatch only on rows that are. The markers only
 * ever ADD — every session `when` clause carries `(-continued)?` before them,
 * so no existing action is lost.
 *
 * A CONTINUATION row (one carrying a `continuedFrom` — minted by continue-fresh
 * or by a revival) additionally gets `-continued`, inserted between the status
 * and `-archived`, so the menu can offer `agentproto.openContinuationPrevious`
 * ONLY where it means something instead of provoking a dead "not a
 * continuation" info message on every base row. menuGating.test.ts
 * conformance-checks that the marker adds exactly that one command and hides
 * nothing.
 */
export function treeContextValueFor(session: SessionDescriptor, watched?: boolean): string {
  return (
    contextValueFor(session) +
    (session.continuedFrom ? "-continued" : "") +
    (session.archived ? "-archived" : "") +
    (watched ? "-watched" : "")
  )
}

/** Appends an "archived" tag to a description string, e.g. "ws · 2h ago" →
 *  "ws · 2h ago · archived" — or bare "archived" when there was nothing
 *  else to show. */
export function withArchivedTag(description: string, archived: boolean | undefined): string {
  if (!archived) return description
  return description ? `${description} · archived` : "archived"
}

/** contextUsed/contextSize as a rounded percentage string, e.g. "42%". */
export function contextPercent(used?: number, size?: number): string | undefined {
  if (typeof used !== "number" || typeof size !== "number" || size <= 0) return undefined
  return `${Math.round((used / size) * 100)}%`
}

/** Ordered tooltip fields: id, cwd, isolation, pid, startedAt, activity, turnsCompleted, costUsd, tokensIn/Out, context %, blockedOn. */
export function tooltipFieldsFor(session: SessionDescriptor): TooltipField[] {
  const fields: TooltipField[] = [{ label: "id", value: session.id }]
  // WHY the session waits: the daemon's own `awaitingQuestion` (context-
  // continuity fork, agent question, structured prompt) reads "blocked on
  // X — here are the options, check-marked for the recommended one" from the
  // tooltip, so the user never has to open the transcript to learn what to
  // do. Without a question, the calm parked phrase replaces the loud read.
  const awaitingTooltip = questionTooltipFor(session)
  if (awaitingTooltip) fields.push({ label: "waiting on", value: awaitingTooltip })
  // What the session is passively waiting on (newer daemons; absent otherwise).
  // Tooltip only here: the tree row stays one line, the webview row carries the
  // "Waiting on <first> +N" line and its links.
  const waits = session.waitingOn ?? []
  if (waits.length > 0) {
    fields.push({
      label: "waiting on",
      value: waits.map(w => w.label?.trim() || w.kind).join("; "),
    })
  }
  const watcher = session.watcherDetails?.find(d => d.watcherLabel)
  if (waits.length === 0 && (session.watchers ?? 0) > 0) {
    fields.push({
      label: "watched by",
      value: watcher?.watcherLabel ?? `${session.watchers} supervisor${session.watchers === 1 ? "" : "s"}`,
    })
  }
  if (session.cwd) fields.push({ label: "cwd", value: session.cwd })
  // The row shows only the worktree's leaf name (or "in-place"); the tooltip
  // carries the full worktree path and its generation id — the pair that pins
  // one specific worktree, since a later worktree may reuse the same path.
  if (session.worktreePath) {
    fields.push({
      label: "worktree",
      value: session.worktreeId
        ? `${session.worktreePath} (${session.worktreeId})`
        : session.worktreePath,
    })
  } else {
    fields.push({ label: "isolation", value: "in-place" })
  }
  fields.push({ label: "pid", value: session.pid == null ? "—" : String(session.pid) })
  fields.push({ label: "startedAt", value: session.startedAt })
  // The full activity line (the row shows only a truncated lead segment) plus
  // its coarse state — the tooltip is where the untruncated "what it's doing"
  // sentence lives.
  if (session.activitySummary?.text?.trim()) {
    fields.push({
      label: "activity",
      value: session.activitySummary.state
        ? `${session.activitySummary.text} (${session.activitySummary.state})`
        : session.activitySummary.text,
    })
  }
  if (typeof session.turnsCompleted === "number") {
    fields.push({ label: "turns", value: String(session.turnsCompleted) })
  }
  // Parked with background tasks outstanding — the tooltip carries the count
  // the row's suffix summarizes.
  if ((session.pendingBgTasks ?? 0) > 0) {
    fields.push({ label: "bg tasks pending", value: String(session.pendingBgTasks) })
  }
  // Prompts waiting on the queue — mirrors the row's "N queued" badge with
  // the positions the operator can act on.
  const queued = session.queuedPrompts ?? 0
  if (queued > 0) fields.push({ label: "queued", value: `${queued} prompt${queued === 1 ? "" : "s"}` })
  // The adapter's own last turn reported failure in-band — the marker behind
  // the "last turn failed" read an otherwise-idle session shows.
  if (session.lastTurnErroredAt) {
    fields.push({ label: "last turn errored", value: session.lastTurnErroredAt })
  }
  if (typeof session.costUsd === "number") {
    fields.push({ label: "cost", value: `$${session.costUsd.toFixed(4)}` })
  }
  if (typeof session.tokensIn === "number" || typeof session.tokensOut === "number") {
    fields.push({
      label: "tokens",
      value: `${session.tokensIn ?? 0} in / ${session.tokensOut ?? 0} out`,
    })
  }
  const pct = contextPercent(session.contextUsed, session.contextSize)
  if (pct) {
    fields.push({
      label: "context",
      value: `${pct} (${session.contextUsed}/${session.contextSize})`,
    })
  }
  // Only while a turn is actually in flight: a session killed mid-tool-call
  // keeps a stale blockedOn/busy forever (the daemon clears them in the turn's
  // finally, which never runs for a generator that is never resumed), and a
  // tooltip claiming a dead session is "blockedOn: command" is just wrong.
  if (session.blockedOn && isBlocked(session)) {
    fields.push({ label: "blockedOn", value: session.blockedOn })
  }
  return fields
}

/** True only when the session is taking a turn right now — the sole state in which blockedOn means anything. */
export function isBlocked(session: SessionDescriptor): boolean {
  return Boolean(session.blockedOn) && !TERMINAL_STATUSES.has(session.status) && Boolean(session.busy)
}

/** running-first, then most-recently-active desc (lastActivityAt → lastOutputAt → startedAt), with deterministic tie-breakers. */
export function compareSessions(a: SessionDescriptor, b: SessionDescriptor): number {
  const ra = isRunning(a)
  const rb = isRunning(b)
  if (ra !== rb) return ra ? -1 : 1
  const ta = recencyTimestamp(a)
  const tb = recencyTimestamp(b)
  if (ta !== tb) return tb - ta
  // Deterministic tie-breakers: startedAt desc, then id desc.
  const sa = Date.parse(a.startedAt)
  const sb = Date.parse(b.startedAt)
  if (!Number.isNaN(sa) && !Number.isNaN(sb) && sa !== sb) return sb - sa
  return b.id.localeCompare(a.id)
}

function recencyTimestamp(session: SessionDescriptor): number {
  const iso = session.lastActivityAt ?? session.lastOutputAt ?? session.startedAt
  const ms = Date.parse(iso)
  return Number.isNaN(ms) ? 0 : ms
}

/**
 * Collapse a resume chain to its tail: hide any session `S` for which some
 * OTHER session in the SAME input list has `resumedFrom === S.id`. A restart
 * mints a new session id and links back via `resumedFrom` (see the runtime's
 * `SessionDescriptor.resumedFrom` doc), so left unfiltered the tree shows
 * both the dead predecessor and its live successor as separate rows with
 * the same title. This hides the predecessor — transitively, so a chain
 * A→B→C (B resumed from A, C resumed from B) collapses to just C — without
 * dropping anything a survivor doesn't already cover: the predecessor's own
 * conversation is still reachable through the survivor's stitched transcript
 * (transcriptPanelController.ts's resume-chain stitch).
 *
 * Deliberately independent of `buildSessionTree`'s parentSessionId nesting —
 * `resumedFrom` is a REPLACEMENT relationship (same conversation, new
 * session id), not a spawner/subagent one, and a hidden predecessor must
 * never become a `SessionNode.children` entry: that array drives the
 * "N subagents" tree-row suffix (`descriptionFor`'s `ctx.childCount`), and a
 * resumed-from predecessor is not a subagent — it would misreport the count.
 *
 * A `resumedFrom` pointing at an id absent from `sessions` (successor
 * filtered out, e.g. archived, or the predecessor already missing from the
 * list) is ignored: nothing in `sessions` claims that id via `resumedFrom`
 * lookup unless the id is actually present as a session's own `id`, so the
 * predecessor stays visible whenever its successor isn't. Caller applies
 * this AFTER `filterSessions` — see sessionsTree.ts's `rebuild` — so a
 * predecessor is only hidden when its successor is actually shown.
 */
export function collapseResumeChains(sessions: readonly SessionDescriptor[]): SessionDescriptor[] {
  const resumedFromIds = new Set<string>()
  for (const session of sessions) {
    if (session.resumedFrom) resumedFromIds.add(session.resumedFrom)
  }
  return sessions.filter(session => !resumedFromIds.has(session.id))
}

/**
 * Group sessions into a parent/child tree: roots are sessions without a
 * (resolvable) parentSessionId; children are nested under their parent's
 * node (orchestrator subtrees). A parentSessionId pointing at an id absent
 * from the input list is treated as a root, so no session is ever dropped.
 * Every level (roots + each children array) is sorted per compareSessions.
 */
export function buildSessionTree(sessions: readonly SessionDescriptor[]): SessionNode[] {
  const byId = new Map<string, SessionNode>()
  for (const session of sessions) {
    if (!session?.id) continue
    byId.set(session.id, { session, children: [] })
  }

  const roots: SessionNode[] = []
  for (const node of byId.values()) {
    const parentId = node.session.parentSessionId
    const parent = parentId ? byId.get(parentId) : undefined
    if (parent && parent !== node) {
      parent.children.push(node)
    } else {
      roots.push(node)
    }
  }

  const sortTree = (nodes: SessionNode[]): void => {
    nodes.sort((a, b) => compareSessions(a.session, b.session))
    for (const node of nodes) sortTree(node.children)
  }
  sortTree(roots)
  return roots
}

const MS_PER_MINUTE = 60_000
const MS_PER_HOUR = 60 * MS_PER_MINUTE
const MS_PER_DAY = 24 * MS_PER_HOUR

/** Which side of the divider a session's `startedAt` falls on, relative to `now`. An unparsable startedAt is "older". */
export function bucketFor(session: SessionDescriptor, now: number): TimeBucket {
  const started = Date.parse(session.startedAt)
  if (Number.isNaN(started)) return "older"
  return now - started < MS_PER_DAY ? "recent" : "older"
}

/**
 * Human relative time for an ISO timestamp, e.g. "5 days ago", "2 hrs ago",
 * "just now". Clamps a negative delta (clock skew / future timestamp) to
 * "just now" rather than a nonsensical negative duration. An unparsable
 * `iso` renders as "—".
 */
export function relativeTime(iso: string, now: number): string {
  const then = Date.parse(iso)
  if (Number.isNaN(then)) return "—"
  const diffMs = Math.max(0, now - then)
  if (diffMs < 45_000) return "just now"
  const minutes = Math.floor(diffMs / MS_PER_MINUTE)
  if (minutes < 60) return `${minutes} min${minutes === 1 ? "" : "s"} ago`
  const hours = Math.floor(diffMs / MS_PER_HOUR)
  if (hours < 24) return `${hours} hr${hours === 1 ? "" : "s"} ago`
  const days = Math.floor(diffMs / MS_PER_DAY)
  if (days < 30) return `${days} day${days === 1 ? "" : "s"} ago`
  const months = Math.floor(days / 30)
  if (months < 12) return `${months} month${months === 1 ? "" : "s"} ago`
  const years = Math.floor(days / 365)
  return `${years} year${years === 1 ? "" : "s"} ago`
}

export const SEPARATOR_ID = "separator-older"

/** Box-drawing rule around the divider's caption. Fixed width: a tree row can't measure the sidebar. */
const RULE = "─".repeat(8)

/**
 * Session roots as a FLAT top-level row list, with a single divider row
 * separating those started in the last 24h from the older ones.
 *
 * Recency is a top-level concern only: orchestrator subtrees
 * (parentSessionId nesting from buildSessionTree) stay intact under whichever
 * side their root lands on — a child never migrates across the divider on its
 * own `startedAt`.
 *
 * The divider is emitted ONLY when both sides are non-empty: a rule with
 * nothing above or below it separates nothing, and would just read as a
 * broken row.
 */
export function buildSessionRows(sessions: readonly SessionDescriptor[], now: number): TreeNode[] {
  const recent: SessionNode[] = []
  const older: SessionNode[] = []
  for (const root of buildSessionTree(sessions)) {
    if (bucketFor(root.session, now) === "recent") recent.push(root)
    else older.push(root)
  }

  if (recent.length === 0 || older.length === 0) return [...recent, ...older]
  const separator: SeparatorNode = {
    kind: "separator",
    id: SEPARATOR_ID,
    label: `${RULE} older than 24h ${RULE}`,
  }
  return [...recent, separator, ...older]
}

/** Compact duration for a silence window: "45s", "12min", "3h", "2d". */
export function formatDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}min`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h`
  return `${Math.floor(hours / 24)}d`
}
