/**
 * Pure sessions-WEBVIEW row/section model — NO vscode import, so it's
 * unit-testable under plain vitest (sessionsWebviewPanel.ts wraps this into
 * the webview's HTML/postMessage payload, same split as sessionsTree.ts vs.
 * sessionsTree.logic.ts).
 *
 * DESIGN B — "Attention-first sections" (validated 2026-08-07). The seven
 * status tabs are gone: status is no longer a control the operator drives, it
 * is the SORT ORDER the list organizes itself into. Every session falls into
 * exactly one of seven fixed-priority sections —
 *   Needs you → Running → Waiting → Attention → Failed → Quiet → Earlier
 * — keyed off the shared classifier (`fineStatusFor` in
 * `@agentproto/runtime/session-status`), the same source the tree icon, the
 * status bar and the status filter read, so the webview never disagrees with
 * them about what a session IS. A parent delegating to busy sub-agents, a
 * session with a pending wake-up and a session a supervisor is watching sit in
 * Waiting. A session that ended its turn with background tasks still
 * outstanding and no wake-up path ("bg-unwatched") folds into Quiet with the
 * rest of the idle sessions, told apart only by its own amber dot
 * (`.dot.bg-unwatched`) and a small pulsing dot after its cost tag. The
 * section counts come from the shared `countSessions`.
 *
 * Navigation collapses to two axes only, both reusing logic that already
 * exists (NO daemon changes):
 *   - a top PROJECT RAIL (All + one chip per workspace, each with a count and
 *     a tiny ochre dot when that project holds a session awaiting the human),
 *   - an `Agents | Auto` SEGMENTED CONTROL. Agents = human-origin sessions
 *     (the default); Auto = machine-origin sessions, reusing
 *     `isMachineOrigin` (sessionsGroups.logic.ts) plus the cron-origin tell,
 *     grouped into Gate reviews / Crons / Tasks. Shell sessions (PTY
 *     terminals, raw command executions) are NOT carried here — they moved
 *     to the Activity panel (activityWebview.logic.ts).
 *
 * Deliberately thin: activity classification, isolation labels, cost/context
 * formatting, workspace resolution, and resume-chain collapsing are all
 * DELEGATED to the tree's own logic modules — this module only reshapes their
 * output into the flat, section-organized row model the webview paints.
 *
 * ARCHITECTURE NOTE (progressive loading): the webview consumes
 * {@link SessionSummary} rows from `GET /sessions/summaries` rather than the
 * full `SessionDescriptor` snapshot. A summary carries every field this panel
 * renders and excludes the large resume/transcript/policy context the panel
 * never shows, keeping first paint bounded even with hundreds of sessions.
 */

import type { SessionSummary, WorkspacesConfig } from "../client/types.js"
// Runtime-owned classifier (one table, not a client copy) — same source
// import precedent as nativeConversation.ts / harnessesWebviewPanel.ts.
import { isConversationTerminal } from "../../../runtime/src/conversations/conversation-store.js"
import { isLiveSession } from "../commands/sessionActions.logic.js"
import { adapterLogoFor, type AdapterLogo } from "./adapterIcon.logic.js"
import { outcomeHintFor } from "./sessionOutcome.logic.js"
import { AWAITING_WITHOUT_QUESTION_TEXT } from "../commands/answerSessionQuestion.logic.js"
import { canArchive, canUnarchive } from "../commands/sessionArchive.logic.js"
import { shortSessionId } from "../client/sessionName.js"
import { isMachineOrigin } from "../views/sessionsGroups.logic.js"
import { findWorkspaceByPath } from "../services/workspaces.logic.js"
import { isPendingSession } from "../services/pending.logic.js"
import {
  EMPTY_FILTER,
  filterSessions,
  type SessionFilterState,
} from "../views/sessionFilter.logic.js"
import {
  ACTIVITY_ROW_MAX,
  collapseResumeChains,
  compareSessions,
  contextPercent,
  fineStatusOf,
  formatDuration,
  isolationLabelFor,
  labelFor,
  relativeTime,
} from "../views/sessionsTree.logic.js"
import {
  DEFAULT_ATTENTION_DELAY_SEC,
  FINE_STATUS_RANK,
  SESSION_SECTION_ORDER,
  busierFineStatus,
  countSessions,
  deriveChildrenBusy,
  sectionOf,
  type SessionCounts,
  type SessionFineStatus,
  type SessionSection,
} from "@agentproto/runtime/session-status"

/**
 * Cost as the row's trailing money tag, e.g. "$1.24" — undefined (renders
 * nothing) for a session with no cost yet.
 */
export function formatCost(costUsd: number | undefined): string | undefined {
  if (typeof costUsd !== "number" || !(costUsd > 0)) return undefined
  return `$${costUsd.toFixed(2)}`
}

/**
 * Internal bookkeeping lines the daemon may leave in `activitySummary.text`
 * that must NEVER surface as a row preview — they aren't a real user/agent
 * message. Two shapes are filtered:
 *   - a leading role tag the runtime prefixes onto injected lines, e.g.
 *     "[context] …", "[continuity] …", "[system] …";
 *   - the context-continuity decision line itself even when it arrives
 *     un-tagged, e.g. "context at 69% — waiting for user decision (continue
 *     fresh…)".
 * Kept deliberately narrow so a genuine message that merely mentions "context"
 * is never swallowed.
 */
const SYSTEM_PREVIEW_TAG = /^\s*\[(context|continuity|system|compaction|checkpoint|internal)\]/i
const CONTINUITY_PHRASE =
  /context at \d+%|waiting for user decision|continue fresh|continuing fresh|context (window )?(is )?(full|at capacity|nearly full)/i

/** True when a preview candidate is the daemon's own context/system bookkeeping rather than a genuine user/agent message. */
export function isSystemPreviewLine(text: string): boolean {
  return SYSTEM_PREVIEW_TAG.test(text) || CONTINUITY_PHRASE.test(text)
}

/**
 * Flatten inline Markdown to plain text for a single-line preview — the row's
 * preview is one clamped line, so the raw markers ("**bold**", "`code`",
 * "[label](url)") must not leak through as literal punctuation. Deliberately
 * lossy and dependency-free (the full renderMarkdown is for the transcript
 * book, not a sidebar row): strips emphasis/code/heading/quote/list markers,
 * unwraps links to their label, and collapses all whitespace to single spaces.
 */
export function stripMarkdownToText(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ") // fenced code blocks
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1") // images → alt
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1") // links → label
    .replace(/`+/g, "") // inline code ticks
    .replace(/(\*\*|__)(.*?)\1/g, "$2") // bold
    .replace(/(\*|_)(.*?)\1/g, "$2") // italic
    .replace(/^\s{0,3}#{1,6}\s+/gm, "") // ATX headings
    .replace(/^\s{0,3}>\s?/gm, "") // blockquotes
    .replace(/^\s{0,3}([-*+]|\d+\.)\s+/gm, "") // list markers
    .replace(/\s+/g, " ") // collapse whitespace → single line
    .trim()
}

/**
 * The row's preview line — the last genuine user/agent message, markdown
 * stripped and clamped to a single truncated line. Sourced from the daemon's
 * `activitySummary.text` (its "what is this doing now" heuristic), but with the
 * runtime's internal context-continuity / system lines filtered out
 * ({@link isSystemPreviewLine}) so a row never shows "[context] context at 69%
 * — waiting for user decision" in place of real work. Returns undefined when
 * there is nothing genuine to show — better a bare row than a misleading one.
 */
export function previewTextFor(session: Pick<SessionSummary, "activitySummary">): string | undefined {
  const raw = session.activitySummary?.text?.trim()
  if (!raw || isSystemPreviewLine(raw)) return undefined
  const plain = stripMarkdownToText(raw)
  if (!plain) return undefined
  return plain.length > ACTIVITY_ROW_MAX ? `${plain.slice(0, ACTIVITY_ROW_MAX - 1)}…` : plain
}

/**
 * The row's status: the shared classifier's fine status, unchanged. Each
 * status gets its own CSS class on the dot; only `working` rows pulse (moss),
 * `awaiting` rows take the ochre accent, and `bg-unwatched` rows take the amber
 * bg-task accent — the two signals allowed to catch the eye, kept visually
 * distinct from each other (same dot shape, different color) so "needs a
 * human" and "needs a re-prompt because its own bg work parked it" never read
 * as the same thing.
 */
export type WebviewRowStatus = SessionFineStatus

/** Every fine status, in the classifier's own rank table (one list, no copy). */
const ALL_ROW_STATUSES = Object.keys(FINE_STATUS_RANK) as readonly WebviewRowStatus[]

/**
 * Busiest-first rank, used to roll a collapsed parent up to the busiest state
 * in its subtree and to sort within a section. The shared table, not a copy.
 */
export const ROW_STATUS_RANK: Readonly<Record<WebviewRowStatus, number>> = FINE_STATUS_RANK

/** The busier of two row states (ties keep the first) — the subtree-rollup op. */
export const busierRowStatus: (a: WebviewRowStatus, b: WebviewRowStatus) => WebviewRowStatus = busierFineStatus

/**
 * Short human label per status — the mission header's count words and the
 * row's own status tooltip. `errored-turn` reads "last turn failed", apart from
 * `stalled`: both sit in Attention, but one is a silent turn and the other a
 * failed one, and the fix differs.
 */
export const ROW_STATUS_LABELS: Readonly<Record<WebviewRowStatus, string>> = {
  working: "running",
  starting: "starting",
  delegating: "delegating",
  "waiting-passive": "waiting",
  awaiting: "needs you",
  "idle-awaiting": "waiting for next prompt",
  stalled: "stalled",
  "errored-turn": "last turn failed",
  "bg-unwatched": "bg pending",
  parked: "watched",
  idle: "idle",
  failed: "failed",
  stopped: "stopped",
  done: "done",
}

/**
 * Subtree states that mean "something is happening down there" — a parent
 * holding one of these must NOT hide it behind a collapsed triangle on first
 * paint. `parked`/`bg-unwatched`/`idle` and the terminal states stay folded:
 * they're the bulk, and nothing in them is moving.
 */
const LIVE_SUBTREE_STATUSES: readonly WebviewRowStatus[] = [
  "working",
  "starting",
  "delegating",
  "awaiting",
  "stalled",
  "errored-turn",
]

/**
 * Whether a parent row starts EXPANDED when the operator has expressed no
 * preference for it. Keyed off the row's rolled-up subtree status
 * ({@link subtreeRollup}), so a supervisor with a working sub-agent opens by
 * default while a supervisor whose children are all done stays folded.
 *
 * Collapsed-by-default used to be unconditional, which made live sub-agents
 * invisible at first paint — the operator saw a "Running 4" header over two
 * painted rows and read it as the panel losing sessions.
 */
export function defaultExpandedFor(subtreeStatus: WebviewRowStatus): boolean {
  return LIVE_SUBTREE_STATUSES.includes(subtreeStatus)
}

/**
 * The row's presented status: the shared classifier's fine status
 * (`fineStatusFor`), with this panel's clock and grace window threaded in. The
 * same call feeds the tree icon, the status bar, the filter and the watched-
 * session toasts, so the dot a row paints and the glyph the tree paints for the
 * same session cannot disagree.
 */
export function webviewRowStatus(
  session: SessionSummary,
  now?: number,
  attentionDelaySec?: number,
): WebviewRowStatus {
  return fineStatusOf(session, now, attentionDelaySec)
}

// ─── Waiting-on display ─────────────────────────────────────────────────────

/** Where a "waiting on" / "watched by" line leads when clicked. Only a session
 *  (open it) or an http(s) url (open externally) is navigable here; every other
 *  target type is tooltip-only for now. */
export type WaitLink = { kind: "session"; sessionId: string } | { kind: "url"; url: string }

/** What a row shows when it waits on something, or is watched by someone. */
export interface WebviewWaiting {
  /** "Waiting on <first entry label>" or "Watched by <watcher>". */
  text: string
  /** How many further entries the line elides ("+N"); 0 when there are none. */
  more: number
  /** Every entry, one per line, for the hover tooltip. */
  tooltip: string
  /** Link for the FIRST entry, when its target is navigable. */
  link: WaitLink | undefined
}

const WAIT_KIND_FALLBACK_LABEL: Readonly<Record<NonNullable<SessionSummary["waitingOn"]>[number]["kind"], string>> = {
  subagent: "a sub-agent",
  "background-task": "a background task",
  follow: "a followed session",
  watch: "a watch",
  schedule: "a scheduled prompt",
  approval: "an approval",
  inbox: "inbox",
  restart: "a restart",
  supervisor: "a supervisor",
  "tool-job": "a tool job",
}

const WAIT_LABEL_MAX = 60

function clampLabel(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length > WAIT_LABEL_MAX ? `${flat.slice(0, WAIT_LABEL_MAX - 1)}…` : flat
}

/** An http(s) url, or undefined: a `javascript:` or `file:` target must never
 *  become a link. */
export function safeHttpUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  try {
    const u = new URL(raw)
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : undefined
  } catch {
    return undefined
  }
}

function linkForTarget(
  target: { type: string; id: string; url?: string } | undefined,
): WaitLink | undefined {
  if (!target) return undefined
  if (target.type === "session" && target.id) return { kind: "session", sessionId: target.id }
  if (target.type === "url") {
    const url = safeHttpUrl(target.url ?? target.id)
    return url ? { kind: "url", url } : undefined
  }
  return undefined
}

const TERMINAL_ROW_STATUSES: ReadonlySet<WebviewRowStatus> = new Set(["failed", "stopped", "done"])

/**
 * The "Waiting on …" / "Watched by …" line for a row, or undefined when there
 * is nothing to say. `waitingOn` (filled by newer daemons; treated as optional)
 * wins: its first entry's label, "+N" for the rest, and a link when the first
 * entry's `target.type` is `session` (open it) or `url` (open externally). A
 * `parked` row with no `waitingOn` reads "Watched by <watcherLabel>" from
 * `watcherDetails`, linked to the watching session when it has an id. Ended
 * rows show neither.
 */
export function waitingDisplayFor(
  session: Pick<SessionSummary, "waitingOn" | "watcherDetails" | "watchers">,
  status?: WebviewRowStatus,
): WebviewWaiting | undefined {
  if (status !== undefined && TERMINAL_ROW_STATUSES.has(status)) return undefined
  const entries = session.waitingOn ?? []
  if (entries.length > 0) {
    const first = entries[0]!
    const label = (e: (typeof entries)[number]): string =>
      clampLabel(e.label ?? "") || WAIT_KIND_FALLBACK_LABEL[e.kind] || e.kind
    const tooltip = entries
      .map(e => `${label(e)} (${e.kind}${e.until ? `, until ${e.until}` : ""})`)
      .join("\n")
    return {
      text: `Waiting on ${label(first)}`,
      more: entries.length - 1,
      tooltip,
      link: linkForTarget(first.target),
    }
  }
  if (status === undefined || status === "parked") {
    const details = session.watcherDetails ?? []
    const total = Math.max(details.length, session.watchers ?? 0)
    if (total === 0) return undefined
    const first = details[0]
    const name = first?.watcherLabel ? clampLabel(first.watcherLabel) : ""
    return {
      text: name ? `Watched by ${name}` : "Watched",
      more: total - 1,
      tooltip: details.length
        ? details.map(d => `${d.watcherLabel ? clampLabel(d.watcherLabel) : "a supervisor"} (waiting for ${d.event})`).join("\n")
        : `${total} supervisor${total === 1 ? "" : "s"} waiting on this session`,
      link: first?.watcherSessionId ? { kind: "session", sessionId: first.watcherSessionId } : undefined,
    }
  }
  return undefined
}

/** Per-row lifecycle action exposed by the webview. */
export type RowAction = "stop" | "archive" | "unarchive"

export function rowActionFor(session: SessionSummary): RowAction | undefined {
  if (isPendingSession(session)) return undefined
  if (canUnarchive(session)) return "unarchive"
  if (isLiveSession(session)) return "stop"
  if (canArchive(session)) return "archive"
  return undefined
}

/** Stable, theme-agnostic accent palette for the workspace color square. Mid-luminance so the color reads as an accent in both light and dark themes. */
export const WORKSPACE_PALETTE: readonly string[] = [
  "#c45c26", // orange
  "#2a8f5c", // green
  "#3b82f6", // blue
  "#8b5cf6", // purple
  "#d946ef", // magenta
  "#0ea5e9", // cyan
  "#ca8a04", // gold
  "#ef4444", // red
]

/** Human-readable names for {@link WORKSPACE_PALETTE}, same order — accessible labels for the color-picker swatches. */
export const WORKSPACE_PALETTE_NAMES: readonly string[] = [
  "Orange",
  "Green",
  "Blue",
  "Purple",
  "Magenta",
  "Cyan",
  "Gold",
  "Red",
]

/** Dedicated index for rows with no resolvable workspace — a neutral gray outside the accent palette. */
export const UNASSIGNED_COLOR_INDEX = WORKSPACE_PALETTE.length

/** The neutral gray used for {@link UNASSIGNED_COLOR_INDEX} — also selectable as a swatch on any workspace. */
export const UNASSIGNED_COLOR_CSS = "#808080"

/** Sentinel slug for the "no resolvable workspace" bucket in the project rail. */
export const UNASSIGNED_SLUG = "__unassigned__"

/** Per-slug user color override — a palette index (0..{@link UNASSIGNED_COLOR_INDEX}), keyed by workspace slug. */
export type WorkspaceColorOverrides = Readonly<Record<string, number>>

/** Resolve a palette index (including {@link UNASSIGNED_COLOR_INDEX}) to its css color. */
function cssForPaletteIndex(index: number): string {
  return index === UNASSIGNED_COLOR_INDEX ? UNASSIGNED_COLOR_CSS : WORKSPACE_PALETTE[index]!
}

/** Whether a value is a valid palette index an override may carry — an integer in [0, {@link UNASSIGNED_COLOR_INDEX}]. */
export function isValidColorIndex(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= UNASSIGNED_COLOR_INDEX
}

/** Relative luminance of an sRGB color (for accessibility sanity checks). */
export function relativeLuminance(hex: string): number {
  const rgb = [1, 3, 5].map(offset => {
    const v = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * rgb[0]! + 0.7152 * rgb[1]! + 0.0722 * rgb[2]!
}

/**
 * Deterministic, stable workspace color. Hashing the workspace slug means
 * adding or removing workspaces never shifts another workspace's color —
 * this is the fallback used when `overrides` carries no entry for `slug`.
 * An override (set via the rail chip's swatch popover) always wins.
 */
export function workspaceColorFor(
  slug: string,
  overrides?: WorkspaceColorOverrides,
): { index: number; css: string } {
  const override = overrides?.[slug]
  if (isValidColorIndex(override)) {
    return { index: override, css: cssForPaletteIndex(override) }
  }
  if (slug === UNASSIGNED_SLUG) {
    return { index: UNASSIGNED_COLOR_INDEX, css: UNASSIGNED_COLOR_CSS }
  }
  const hash = [...slug].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) >>> 0, 0)
  const index = hash % WORKSPACE_PALETTE.length
  return { index, css: WORKSPACE_PALETTE[index]! }
}

/** Workspace identity attached to a row for the 6px color-square + label. */
export interface WebviewWorkspace {
  slug: string
  label: string
  colorIndex: number
}

/** Which of the two segmented-control lanes a session belongs to. */
export type SessionLane = "agents" | "auto"

/** Auto-lane subgroups, in display order. */
export type AutoGroupKind = "gate" | "cron" | "task"

/** The lineage fields lane classification reads — a subset of SessionSummary. */
type LaneSubject = Pick<SessionSummary, "id" | "origin" | "kind" | "parentSessionId" | "lane">

/** Machine tell on the session's OWN fields only (lineage-blind). */
function ownAutoGroupOf(session: Pick<SessionSummary, "origin" | "kind">): Exclude<AutoGroupKind, "task"> | undefined {
  if (isMachineOrigin(session.origin)) return "gate"
  if (session.origin === "cron") return "cron"
  return undefined
}

/**
 * Whether a child session's lineage root is a human chat session. Walks
 * `parentSessionId` up through `byId`; an unreachable ancestor (parent not
 * loaded / archived / retired by a resume chain) or a cycle counts as NOT
 * human — the child then falls back to the Auto lane's Tasks group, where it
 * at least stays visible instead of nesting under a row that isn't there.
 * A shell root (PTY terminal / raw command session) counts as NOT human too:
 * it lives in the Activity panel now, so its children must not nest under a
 * Sessions row that isn't there.
 */
function lineageRootIsHuman(session: LaneSubject, byId: ReadonlyMap<string, LaneSubject>): boolean {
  const seen = new Set<string>([session.id])
  let cur = session
  while (cur.parentSessionId) {
    const parent = byId.get(cur.parentSessionId)
    if (!parent || seen.has(parent.id)) return false
    if (parent.kind === "terminal" || parent.kind === "command") return false
    seen.add(parent.id)
    cur = parent
  }
  return ownAutoGroupOf(cur) === undefined
}

/**
 * The Auto-lane subgroup a machine-origin session belongs to, or undefined
 * when the session is human-origin (an "Agents"-lane session). Reuses the
 * shared `isMachineOrigin` (today: `gate`) and adds the two other machine
 * tells the webview needs to separate — a cron-fired session (`origin` is
 * `"cron"`, stamped by the cron scheduler) and a raw command execution
 * (`kind === "command"`). No daemon change: these are all existing fields.
 *
 * A session with a `parentSessionId` follows its LINEAGE ROOT when `byId` is
 * given: a subagent spawned under a human chat session stays in the Agents
 * lane (nested under its spawner by `nestByLineage`), while a child of a
 * machine root — or an orphan whose parent isn't loaded — lands in the Auto
 * lane's Tasks group. Without `byId` (lineage unknown) every child is a
 * "task", the pre-#996 reading, kept for lone-session call sites.
 */
export function autoGroupOf(session: LaneSubject, byId?: ReadonlyMap<string, LaneSubject>): AutoGroupKind | undefined {
  const own = ownAutoGroupOf(session)
  if (own) return own
  if (session.parentSessionId) {
    // Server-stamped verdict wins: `listSummaries` resolved this lineage
    // against the daemon's FULL session map (archived parents included), so
    // a stamped row can never flip lanes because of what the CLIENT happens
    // to have paged in. The local walk stays as the fallback for store
    // descriptors and older daemons that don't stamp it.
    if (session.lane) return session.lane === "agents" ? undefined : "task"
    return byId && lineageRootIsHuman(session, byId) ? undefined : "task"
  }
  return undefined
}

/** Human-origin ("agents") vs machine-origin ("auto") — the segmented-control axis. */
export function laneOf(session: LaneSubject, byId?: ReadonlyMap<string, LaneSubject>): SessionLane {
  return autoGroupOf(session, byId) === undefined ? "agents" : "auto"
}

const AUTO_GROUP_LABELS: Readonly<Record<AutoGroupKind, string>> = {
  gate: "Gate reviews",
  cron: "Crons",
  task: "Tasks",
}

export const AUTO_GROUP_ORDER: readonly AutoGroupKind[] = ["gate", "cron", "task"]

/**
 * The cron job id a cron session runs under, extracted from its
 * `cron:<jobId>` label (stamped by the runtime's cron scheduler). Undefined
 * when the session is not a labelled cron run — the collapsing pass then
 * leaves it as its own row.
 */
export function cronJobIdOf(session: Pick<SessionSummary, "label">): string | undefined {
  const match = /^cron:(.+)$/.exec(session.label ?? "")
  return match ? match[1] : undefined
}

/** Short, human tell for a cron job id — `cron_d8ee2e36-abcd-…` → `d8ee2e36`. */
function shortCronId(jobId: string): string {
  const trimmed = jobId.replace(/^cron_/, "").replace(/-.*$/, "").slice(0, 8)
  return trimmed || jobId
}

/**
 * Machine-session name cleanup. A cron/command/gate session carries an
 * unfriendly raw label (`cron:cron_d8ee2e36-…`) that `sessionDisplayName`
 * would surface verbatim; here it collapses to a clean `<kind> · <short id>`:
 *   - gate    → `gate-review`      (no id — the verdict file is the identity)
 *   - cron    → `cron · d8ee2e36`  (the cron job's short id)
 *   - command → `command · f2e358` (the session's short id)
 * Anything else falls through to the shared `labelFor`.
 */
function nameIdentityFor(session: SessionSummary): { name: string; idMono: string | undefined } {
  switch (autoGroupOf(session)) {
    case "gate":
      return { name: "gate-review", idMono: undefined }
    case "cron": {
      const jobId = cronJobIdOf(session)
      return { name: "cron", idMono: jobId ? shortCronId(jobId) : shortSessionId(session.id) }
    }
    case "task":
      return { name: labelFor(session), idMono: undefined }
    default:
      return { name: labelFor(session), idMono: undefined }
  }
}

/**
 * Whether a gate-review session records an approval — surfaced as the row's
 * optional `✓ approved` badge. Heuristic (no structured verdict field on the
 * summary, and no daemon change to add one): the persisted activity line of an
 * approving gate mentions its verdict. Conservative: only gate-lane sessions
 * are ever considered.
 */
export function gateApproved(session: SessionSummary): boolean {
  if (autoGroupOf(session) !== "gate") return false
  return /approv/i.test(session.activitySummary?.text ?? "")
}

/**
 * Tooltip text for the ⚠ stalled badge, or undefined when the daemon's
 * turn-liveness watchdog hasn't flagged this session. `session.stalledSinceMs`
 * is the epoch ms of the last real adapter activity observed before the
 * watchdog tripped — "silent for" is `now - stalledSinceMs`, exactly like
 * the tree's own `silentForMs`, just server-confirmed rather than a live
 * client-side clock comparison.
 */
export function stallTooltipFor(session: SessionSummary, now: number): string | undefined {
  if (typeof session.stalledSinceMs !== "number") return undefined
  const silentFor = formatDuration(Math.max(0, now - session.stalledSinceMs))
  return `no adapter activity for ${silentFor} mid-turn — stream may be dead`
}

/** One rendered row. Flat — Design B organizes by attention section, not by parent/child nesting. */
export interface WebviewRow {
  id: string
  session: SessionSummary
  status: WebviewRowStatus
  /** Human label for {@link status} ({@link ROW_STATUS_LABELS}); the dot's
   *  tooltip and, for `errored-turn`, the chip that tells it apart from a
   *  stall. */
  statusLabel: string
  /** The "Waiting on …" / "Watched by …" line, when there is something to say
   *  ({@link waitingDisplayFor}). Undefined on an older daemon that does not
   *  report `waitingOn`, for an unwatched idle row, and for an ended row. */
  waiting: WebviewWaiting | undefined
  lane: SessionLane
  name: string
  /** The `· <id>` mono segment, for machine rows that split name from id. */
  idMono: string | undefined
  /** Line 2 — the session's live activity summary, clamped; absent when there is none yet.
   *  For an ended session with a derived outcome, the outcome hint instead
   *  (see {@link outcomeHintFor}). */
  message: string | undefined
  /** True when `message` is the muted "no output" hint of an empty outcome. */
  messageMuted: boolean
  /** True when `message` is a failure cause (errored session) — error-styled. */
  messageError: boolean
  /** Row tooltip for `message` — the full `lastError` of a failed session. */
  messageTitle: string | undefined
  /** Line 3 lead segment — "⑂ <worktree>" for an isolated session, the
   *  WORKSPACE label for an in-place one (the posture is the default, so it
   *  isn't worth a word — where it runs is), or "" to render no line at all
   *  (in-place with no resolvable workspace). */
  tag: string
  /** Hover detail for the tag — the cwd path plus the isolation posture.
   *  Undefined when there is nothing more to say than the tag itself. */
  tagTitle: string | undefined
  /** Adapter/harness logo — a brand icon file or a lettermark fallback, see {@link adapterLogoFor}. */
  logo: AdapterLogo
  model: string | undefined
  /** 0–100, or undefined when the daemon hasn't reported a context window yet. */
  ctxPercent: number | undefined
  cost: string | undefined
  time: string
  /** Number of collapsed consecutive cron runs (≥2), else undefined. */
  runs: number | undefined
  /** True when this gate-review row records an approval. */
  approved: boolean
  /** True when the session is kept alive (idle-reaper exempt) — the daemon's
   *  own keepAlive flag. Distinct from BOTH watch signals: not the local eye. */
  watched: boolean
  /** True when the operator PINNED this session (`session.pinned`) —
   *  server-persisted, list-visibility-only. A pinned row is lifted into its
   *  own dedicated "Pinned" group at the top of the list (see
   *  {@link buildSessionsWebviewModel}) rather than staying in its normal
   *  attention section. Deliberately distinct from `watched` (keepAlive) and
   *  `locallyWatched` (the VS Code-only eye) — pin has no operational
   *  side effects, it's purely sort/display. */
  pinned: boolean
  /** The session's ascending position among the pinned sessions
   *  (`SessionSummary.pinnedOrder`, persisted via `POST /sessions/pinned/order`)
   *  — the Pinned group's sort key. Absent on legacy pins, which sort after
   *  every ordered pin (see {@link comparePinned}). */
  pinnedOrder: number | undefined
  /** True when the operator pinned the LOCAL watch eye on this session
   *  (WatchedSessions service) — renders the plain 👁 (no count), with the
   *  "you get a notification" tooltip. Same glyph as the tree's watched prefix. */
  locallyWatched: boolean
  /** Count of live supervisors blocked waiting on this session right now
   *  (#session-visibility) — distinct from `watched` (keepAlive): this is the
   *  real "is anything watching it" signal (wait long-polls / session_monitor).
   *  Drives the eye badge when > 0. */
  watcherCount: number
  /** Background tool starts from the last turn still pending — the session
   *  parked itself with work outstanding. Drives the pulsing bg-tasks dot
   *  after the cost tag when > 0. */
  pendingBgTasks: number
  /** Descendant sessions currently mid-turn (#session-visibility) — drives the
   *  "⟳ N children" delegating badge. */
  childrenBusy: number
  /** Source channel that spawned this session (cowork / vscode / cron / codex),
   *  for the origin chip. Undefined ⇒ unknown/unstamped root. */
  originLabel: string | undefined
  /** Tooltip text for the ⚠ stalled badge — set iff the daemon's
   *  turn-liveness watchdog flagged this session (`session.stalledSinceMs`
   *  present). Distinct from the client-side `status === "stalled"`
   *  heuristic (silence + busy, no `blockedOn` exemption): this is a
   *  server-confirmed signal, so it gets its own badge rather than
   *  reusing the dot color. Undefined ⇒ not currently flagged, no badge. */
  stallTooltip: string | undefined
  /** Nesting depth in the parentSessionId lineage — 0 for a root, +1 per
   *  ancestor present in the same section. Drives the row's indent. */
  depth: number
  /** Lifecycle action for this row, if any. */
  action: RowAction | undefined
  /** Workspace color-square metadata. */
  workspace: WebviewWorkspace | undefined
  /** Mirrors `session.archived` so the UI can style archived rows. */
  archived: boolean
  /** True when at least one loaded session names this one as its
   *  parentSessionId — the depth-0 "open mission view" affordance renders
   *  only on such roots (the whole tree is rendered there, every status
   *  included, so a child that exited stays findable under its parent). */
  focusable: boolean
  /** True for an Auto-Tasks child whose `parentSessionId` resolves to
   *  nothing in the lineage map — the parent is genuinely gone (archived /
   *  GC'd), not merely unpaged. Renders as an "orphaned" chip so the row
   *  isn't mistaken for a task the operator started. */
  orphaned: boolean
}

/** The seven attention sections — the classifier's own list, so a section
 *  added there cannot be missed here. */
export type SectionKey = SessionSection

/** Fixed display priority: Needs you, Running, Waiting, Attention, Failed,
 *  Quiet, Earlier. */
export const SECTION_ORDER: readonly SectionKey[] = SESSION_SECTION_ORDER

const SECTION_LABELS: Readonly<Record<SectionKey, string>> = {
  "needs-you": "Needs you",
  running: "Running",
  waiting: "Waiting",
  attention: "Attention",
  failed: "Failed",
  quiet: "Quiet",
  earlier: "Earlier",
}

/** A section's optional right-aligned hint (only "Earlier" carries one). */
const SECTION_HINTS: Readonly<Partial<Record<SectionKey, string>>> = {
  earlier: "last 24 h",
}

/** Fold a session's status into its attention section — the dot and the
 *  section it lands in are then guaranteed to agree (both derive from the
 *  same `now`-aware `fineStatusFor`, folded by the classifier's `sectionOf`). */
export function sectionFor(
  session: SessionSummary,
  now?: number,
  attentionDelaySec?: number,
): SectionKey {
  return sectionOf(webviewRowStatus(session, now, attentionDelaySec))
}

/** Stable key + label for the dedicated "Pinned" pseudo-group — see
 *  {@link buildSessionsWebviewModel}. A pinned row is lifted here and out of
 *  its normal attention section/Auto subgroup, so it never appears twice. */
export const PINNED_GROUP_KEY = "pinned" as const
export const PINNED_GROUP_LABEL = "Pinned"

/** One rendered, collapsible group — the dedicated Pinned group, an
 *  attention section (Agents lane), or an Auto subgroup. */
export interface WebviewGroup {
  key: SectionKey | AutoGroupKind | typeof PINNED_GROUP_KEY
  label: string
  hint: string | undefined
  rows: WebviewRow[]
}

/** One project-rail chip. `slug === null` is the "All" chip. */
export interface RailEntry {
  slug: string | null
  label: string
  /** Color-square css for a workspace chip; undefined for "All". */
  css: string | undefined
  /** Palette index backing `css` (override or hash default); undefined for "All" — the color-picker's active swatch. */
  colorIndex: number | undefined
  count: number
  /** True when this project holds at least one session awaiting the human. */
  awaiting: boolean
}

export interface SessionsWebviewModel {
  lane: SessionLane
  rail: RailEntry[]
  /** Segmented-control counts for the current project scope. */
  laneCounts: Record<SessionLane, number>
  /** Non-empty sections (Agents lane) or Auto subgroups, in fixed order. */
  groups: WebviewGroup[]
  /** The shared classifier's counts (`countSessions`) over the selected lane's
   *  rows: every session counts once, in its own state, children included and
   *  never in their parent's. `counts.bySection` is the number a section's
   *  header stands for, pinned rows included (a pinned row sits in the Pinned
   *  group but still counts in its own section here). */
  counts: SessionCounts
  /** Rows actually rendered across all groups (after cron collapsing). */
  shownCount: number
  /** Summaries currently loaded into the webview (the available result set). */
  loadedCount: number
  /** Total sessions the daemon reports for this view. */
  serverTotal: number
}

export interface BuildSessionsWebviewModelOptions {
  lane: SessionLane
  /** Selected project rail chip — a workspace slug, {@link UNASSIGNED_SLUG}, or null for "All". */
  project: string | null
  /** The filter input's live text — whitespace-tokenized, each token matched (AND, case-insensitive)
   *  against name/command/cwd/id via the reused sessionFilter predicate. */
  search: string
  now: number
  /** Grace window (seconds) for the shared presence classifier — a session
   *  that just finished a turn stays in the "Running" section for this long.
   *  Resolved by the caller (config `sessions.attentionDelaySec`); defaults to
   *  the shared 60s. */
  attentionDelaySec?: number
  /** Daemon's total session count for this view; defaults to the loaded count. */
  serverTotal?: number
  /** Switch to the archived-only view (the "show archived" toggle). Default
   *  false — the active-only view, exactly as before. When true the pool is
   *  ONLY archived rows; active sessions are excluded, not merged in — the
   *  two states are mutually exclusive views, not additive. */
  includeArchived?: boolean
  /** How many rows the panel has actually paged in from the server, for the
   *  "N of M loaded" footer. Defaults to the input length; pass it explicitly
   *  when the input is padded with live/pinned rows that aren't paged results. */
  loadedCount?: number
  /** Per-slug workspace color overrides (host-persisted via globalState) — see {@link workspaceColorFor}. */
  colorOverrides?: WorkspaceColorOverrides
  /** Locally-watched session ids (WatchedSessions service) — drives the plain
   *  👁 (no count) chip, the same watch glyph the tree renders. */
  watchedIds?: ReadonlySet<string>
  /**
   * Lineage-resolution map covering the FULL client-side snapshot (the
   * SessionStore's non-archived descriptors), not just the paged summaries
   * passed as `sessions`. Lane classification walks `parentSessionId`
   * through this — without it, a live child pinned into the pool ahead of
   * its (recency-sorted, later-page) parent reads as an orphan and lands in
   * Auto → Tasks until "Load more" happens to fetch the parent. The paged
   * summaries are always overlaid on top (fresher fields win); omitting
   * this keeps the old page-local behaviour for lone-call-site users.
   */
  lineageById?: ReadonlyMap<string, LaneSubject>
}

/** The classification map: the full-store lineage snapshot (when given)
 *  overlaid with the loaded summaries, so paged rows win on freshness. */
function lineageMap(
  sessions: readonly SessionSummary[],
  lineageById: ReadonlyMap<string, LaneSubject> | undefined,
): ReadonlyMap<string, LaneSubject> {
  const merged = new Map<string, LaneSubject>(lineageById ?? [])
  for (const s of sessions) merged.set(s.id, s)
  return merged
}

/** Resolve a session's workspace to a stable slug/label, or undefined when unassigned. */
function workspaceFor(
  config: WorkspacesConfig,
  session: Pick<SessionSummary, "cwd" | "workspaceSlug">,
): { slug: string; label: string } | undefined {
  if (session.cwd) {
    const byPath = findWorkspaceByPath(config, session.cwd)
    if (byPath) return { slug: byPath.slug, label: byPath.label ?? byPath.slug }
  }
  if (session.workspaceSlug && session.workspaceSlug !== "default") {
    const bySlug = config.workspaces.find(w => w.slug === session.workspaceSlug)
    if (bySlug) return { slug: bySlug.slug, label: bySlug.label ?? bySlug.slug }
  }
  return undefined
}

/** The rail slug a session belongs to — its workspace slug, or the unassigned sentinel. */
function projectSlugOf(config: WorkspacesConfig, session: SessionSummary): string {
  return workspaceFor(config, session)?.slug ?? UNASSIGNED_SLUG
}

function toRow(
  session: SessionSummary,
  now: number,
  config: WorkspacesConfig,
  colorOverrides: WorkspaceColorOverrides | undefined,
  watchedIds: ReadonlySet<string> | undefined,
  byId: ReadonlyMap<string, LaneSubject> | undefined,
  attentionDelaySec?: number,
): WebviewRow {
  const pctStr = contextPercent(session.contextUsed, session.contextSize)
  const ws = workspaceFor(config, session)
  const identity = nameIdentityFor(session)
  const isolation = isolationLabelFor(session)
  const rowStatus = webviewRowStatus(session, now, attentionDelaySec)
  // A starting session usually has no activity yet — never let it look like it
  // said something; a quiet "booting…" in the preview slot is truthful.
  // An ENDED session with a derived outcome says what it produced instead of
  // its last activity line ("no output", muted, when it produced nothing).
  const hint = outcomeHintFor(session)
  // WHY the row waits: the daemon's `awaitingQuestion` (context-continuity
  // fork, agent question, structured prompt) becomes the row's line-2
  // message — the "what do I do" answer, same text the tree row leads with.
  // Flagged-without-question sessions get the calm parked phrase instead of
  // an alarming read.
  const questionOverride =
    session.awaitingInput === true
      ? session.awaitingQuestion?.text?.trim() ||
        (session.awaitingPermission ? undefined : AWAITING_WITHOUT_QUESTION_TEXT)
      : undefined
  const message = questionOverride ?? hint?.text ?? previewTextFor(session) ?? (rowStatus === "starting" ? "booting…" : undefined)
  const inPlace = isolation === "in-place"
  const tagTitleParts = [session.cwd, inPlace ? "runs in-place" : "isolated worktree"].filter(
    (p): p is string => Boolean(p),
  )
  return {
    id: session.id,
    session,
    status: rowStatus,
    statusLabel: ROW_STATUS_LABELS[rowStatus],
    waiting: waitingDisplayFor(session, rowStatus),
    lane: laneOf(session, byId),
    orphaned:
      autoGroupOf(session, byId) === "task" &&
      session.parentSessionId !== undefined &&
      byId !== undefined &&
      !byId.has(session.parentSessionId),
    name: identity.name,
    idMono: identity.idMono,
    message,
    messageMuted: hint?.muted === true,
    messageError: hint?.error === true,
    messageTitle: hint?.title,
    tag: inPlace ? (ws?.label ?? "") : isolation,
    tagTitle: tagTitleParts.length > 0 ? tagTitleParts.join(" · ") : undefined,
    logo: adapterLogoFor(session.adapterSlug ?? session.kind),
    model: session.model,
    ctxPercent: pctStr ? Number(pctStr.slice(0, -1)) : undefined,
    cost: formatCost(session.costUsd),
    time: relativeTime(session.lastActivityAt ?? session.lastOutputAt ?? session.startedAt, now),
    runs: undefined,
    approved: gateApproved(session),
    watched: session.keepAlive === true,
    pinned: session.pinned === true,
    pinnedOrder: typeof session.pinnedOrder === "number" ? session.pinnedOrder : undefined,
    locallyWatched: watchedIds?.has(session.id) === true,
    watcherCount: session.watchers ?? 0,
    pendingBgTasks: session.pendingBgTasks ?? 0,
    childrenBusy: session.childrenBusy ?? 0,
    originLabel: session.origin,
    stallTooltip: stallTooltipFor(session, now),
    depth: 0,
    action: rowActionFor(session),
    workspace: ws
      ? { slug: ws.slug, label: ws.label, colorIndex: workspaceColorFor(ws.slug, colorOverrides).index }
      : undefined,
    archived: session.archived === true,
    focusable: false,
  }
}

/**
 * Collapse consecutive runs of the SAME cron job into one row carrying an
 * `×N runs` count and the latest run's outcome. Input must be sorted
 * recency-first (as the caller does): the first row of each consecutive
 * same-job streak is the most recent, so it becomes the surviving row and the
 * streak length rides along as `runs`. A row that is not a labelled cron run,
 * or that breaks the streak, stands on its own.
 */
export function collapseCronRuns(rows: readonly WebviewRow[]): WebviewRow[] {
  const out: WebviewRow[] = []
  let i = 0
  while (i < rows.length) {
    const head = rows[i]!
    const jobId = cronJobIdOf(head.session)
    if (!jobId) {
      out.push(head)
      i += 1
      continue
    }
    let count = 1
    while (i + count < rows.length && cronJobIdOf(rows[i + count]!.session) === jobId) {
      count += 1
    }
    out.push(count > 1 ? { ...head, runs: count } : head)
    i += count
  }
  return out
}

/**
 * The shared front half of the model pipeline: the archived/archived-only
 * pool, resume-chain collapse, recency sort, and the flat {@link WebviewRow}
 * map (with `focusable` stamped from the pool's own lineage). Both the
 * sectioned list ({@link buildSessionsWebviewModel}) and the mission view
 * ({@link buildFocusViewModel}) consume it so they can never disagree about
 * what a session IS.
 */
function buildRowPool(
  sessions: readonly SessionSummary[],
  workspaces: WorkspacesConfig,
  opts: BuildSessionsWebviewModelOptions,
): WebviewRow[] {
  // The "show archived" toggle switches between two disjoint views, not an
  // additive merge: OFF shows ONLY active rows, ON shows ONLY archived rows
  // (an archive action slides a row from the active view into the archived
  // one, never both). Resume-chain predecessors collapse to their live tail,
  // same as the tree. Shell sessions (plain-shell PTYs, raw command
  // executions) live in the Activity panel — but a CONVERSATION terminal
  // (a native provider TUI like claude/hermes in a PTY,
  // `isConversationTerminal` — the runtime-owned classifier) is a trackable
  // session and stays in this list. Activity → Terminals still lists every
  // PTY: two doors to the same row.
  const pool = (opts.includeArchived
    ? sessions.filter(s => s.archived === true)
    : sessions.filter(s => s.archived !== true)
  ).filter(s => s.kind !== "command" && (s.kind !== "terminal" || isConversationTerminal(s)))
  // A daemon that predates `childrenBusy` leaves it unset: derive it from the
  // loaded lineage (the same rule the registry applies) so a delegating parent
  // still reads as one, and so every row and every count sees the same value.
  const derivedBusy = deriveChildrenBusy(pool.map(s => ({ ...s })))
  const visible = collapseResumeChains(pool).map(s =>
    s.childrenBusy === undefined && (derivedBusy.get(s.id) ?? 0) > 0
      ? { ...s, childrenBusy: derivedBusy.get(s.id) }
      : s,
  )

  // Lane identity is intrinsic, so lineage is resolved over EVERY loaded
  // session (not just the visible survivors) PLUS the full-store snapshot
  // when the caller provides one: a child whose parent is collapsed away —
  // or simply hasn't been paged in yet — still knows which lane it belongs to.
  const byId = lineageMap(sessions, opts.lineageById)

  // Focus-affordance roots: every id some loaded row names as its parent.
  // A parent whose child has EXITED is still a root — that is exactly the
  // post-mortem case the mission view exists for.
  const parentIds = new Set<string>()
  for (const s of visible) {
    const p = s.parentSessionId
    if (p && p !== s.id) parentIds.add(p)
  }

  const rows = visible
    .slice()
    .sort((a, b) => compareSessions(a, b))
    .map(s => toRow(s, opts.now, workspaces, opts.colorOverrides, opts.watchedIds, byId, opts.attentionDelaySec))
  return rows.map(r => (parentIds.has(r.id) ? { ...r, focusable: true } : r))
}

/** The minimal shape {@link comparePinned} reads — a row (or anything carrying
 *  a session) with an optional daemon-assigned pinned position. */
export interface PinnedOrderSubject {
  pinnedOrder?: number
  session: Pick<SessionSummary, "id" | "startedAt">
}

/**
 * Deterministic tie-break for two pinned rows that carry the SAME ordering
 * signal (both ordered with an equal `pinnedOrder`, or both legacy pins with
 * none): `startedAt` ascending, then id ascending. Deliberately reads NOTHING
 * about activity or running state — the Pinned group's whole contract is that
 * a session getting a new message never moves it.
 */
function pinnedOrderTieBreak(a: PinnedOrderSubject, b: PinnedOrderSubject): number {
  const sa = Date.parse(a.session.startedAt)
  const sb = Date.parse(b.session.startedAt)
  if (!Number.isNaN(sa) && !Number.isNaN(sb) && sa !== sb) return sa - sb
  return a.session.id.localeCompare(b.session.id)
}

/**
 * The Pinned group's sort — ascending `pinnedOrder`, with every row that has
 * one ahead of every legacy pin that doesn't. This is what makes the group's
 * order STABLE: it reads only the daemon-persisted position, never
 * `lastActivityAt`/`lastOutputAt`/running state, so a pinned session receiving
 * a new message keeps its slot (the bug this replaces — the group inherited
 * `compareSessions`' running-first-then-recency order, so any update reshuffled
 * it). Ties and legacy pins fall back to {@link pinnedOrderTieBreak}, so the
 * order is total and reproducible.
 */
export function comparePinned(a: PinnedOrderSubject, b: PinnedOrderSubject): number {
  const ao = typeof a.pinnedOrder === "number" ? a.pinnedOrder : undefined
  const bo = typeof b.pinnedOrder === "number" ? b.pinnedOrder : undefined
  if (ao === undefined || bo === undefined) {
    if (ao === undefined && bo === undefined) return pinnedOrderTieBreak(a, b)
    // Legacy pins sink below every ordered pin.
    return ao === undefined ? 1 : -1
  }
  if (ao !== bo) return ao - bo
  return pinnedOrderTieBreak(a, b)
}

/** Which way a pinned root row moves within the Pinned group. */
export type PinnedMoveDirection = "up" | "down"

/**
 * The list-move behind the Pinned group's up/down buttons: swap `id` one slot
 * toward the top (`"up"`) or bottom (`"down"`) of `ids`, the full ordered list
 * of pinned root ids. Returns the SAME array reference when the move is a
 * no-op — unknown id, first row up, last row down — so a caller can skip the
 * daemon round trip with `===` instead of comparing contents.
 */
export function movePinnedId(
  ids: readonly string[],
  id: string,
  direction: PinnedMoveDirection,
): readonly string[] {
  const from = ids.indexOf(id)
  if (from < 0) return ids
  const to = direction === "up" ? from - 1 : from + 1
  if (to < 0 || to >= ids.length) return ids
  const next = ids.slice()
  const moved = next[from]!
  next[from] = next[to]!
  next[to] = moved
  return next
}

/**
 * The webview's single entry point. Filtering (archived-hidden, resume-chain
 * collapse, search, project) is applied first; the survivors are split into
 * the two lanes for the segmented-control counts and the project rail, then
 * the selected lane's scope is sorted and organized — into the six attention
 * sections (Agents) or the three Auto subgroups (Auto), the latter with
 * consecutive cron runs collapsed.
 */
export function buildSessionsWebviewModel(
  sessions: readonly SessionSummary[],
  workspaces: WorkspacesConfig,
  opts: BuildSessionsWebviewModelOptions,
): SessionsWebviewModel {
  const allRows = buildRowPool(sessions, workspaces, opts)

  // 1. Search filter (reused predicate, on the rows' sessions).
  const baseState: SessionFilterState = { ...EMPTY_FILTER, search: opts.search }
  const searchSurvivors = filterSessions(
    allRows.map(r => r.session),
    baseState,
    workspaces,
  )
  const searchIds = new Set(searchSurvivors.map(s => s.id))
  const searchRows = allRows.filter(r => searchIds.has(r.id))

  // 2. Project rail — counts per project within the CURRENT lane, independent
  //    of the current project selection (the rail IS the selector). A chip
  //    lights its ochre dot when it holds a session awaiting the human.
  const byId = lineageMap(sessions, opts.lineageById)
  const railScope = searchRows.filter(r => laneOf(r.session, byId) === opts.lane)
  const rail = buildRail(railScope.map(r => r.session), workspaces, opts.now, opts.colorOverrides, opts.attentionDelaySec)

  // 3. Segmented-control counts — within the selected project.
  const projectRows =
    opts.project === null
      ? searchRows
      : searchRows.filter(r => projectSlugOf(workspaces, r.session) === opts.project)
  const laneCounts: Record<SessionLane, number> = { agents: 0, auto: 0 }
  for (const r of projectRows) laneCounts[laneOf(r.session, byId)] += 1

  // 4. The list itself — selected lane, already recency-sorted.
  const rows = projectRows.filter(r => laneOf(r.session, byId) === opts.lane)

  // Pinned rows are lifted into their own dedicated group at the very top of
  // the list, ahead of every attention section / Auto subgroup — "stays
  // visible at the top" reads unambiguously as a standalone group rather than
  // a sort-within-group (which a collapsed section would hide). A pinned row
  // is REMOVED from its normal group so it never renders twice; its own
  // status dot/section membership is otherwise unaffected — pin is purely
  // where it's grouped, not what it is.
  //
  // The group's order is the daemon-persisted `pinnedOrder` (see
  // comparePinned), NOT the recency/running order the rest of the pool still
  // sorts by — a pinned session getting a new message must never move.
  const pinnedRows = rows.filter(r => r.pinned).sort((a, b) => comparePinned(a, b))
  const restRows = rows.filter(r => !r.pinned)
  const baseGroups = opts.lane === "agents" ? buildSections(restRows) : buildAutoGroups(restRows)
  const groups =
    pinnedRows.length > 0
      ? [
          { key: PINNED_GROUP_KEY, label: PINNED_GROUP_LABEL, hint: undefined, rows: nestByLineage(pinnedRows) },
          ...baseGroups,
        ]
      : baseGroups
  const shownCount = groups.reduce((n, g) => n + g.rows.length, 0)

  const counts = countSessions(
    rows.map(r => r.session),
    { now: opts.now, attentionDelaySec: opts.attentionDelaySec ?? DEFAULT_ATTENTION_DELAY_SEC },
  )

  return {
    lane: opts.lane,
    rail,
    laneCounts,
    groups,
    counts,
    shownCount,
    loadedCount: opts.loadedCount ?? sessions.length,
    serverTotal: opts.serverTotal ?? sessions.length,
  }
}

function buildRail(
  scope: readonly SessionSummary[],
  workspaces: WorkspacesConfig,
  now: number,
  colorOverrides: WorkspaceColorOverrides | undefined,
  attentionDelaySec: number | undefined,
): RailEntry[] {
  const counts = new Map<string, { count: number; awaiting: boolean; label: string }>()
  let allAwaiting = false
  for (const session of scope) {
    const slug = projectSlugOf(workspaces, session)
    const label =
      slug === UNASSIGNED_SLUG ? "Unassigned" : (workspaceFor(workspaces, session)?.label ?? slug)
    const awaiting = webviewRowStatus(session, now, attentionDelaySec) === "awaiting"
    allAwaiting = allAwaiting || awaiting
    const entry = counts.get(slug)
    if (entry) {
      entry.count += 1
      entry.awaiting = entry.awaiting || awaiting
    } else {
      counts.set(slug, { count: 1, awaiting, label })
    }
  }

  const projectChips: RailEntry[] = [...counts.entries()]
    .map(([slug, { count, awaiting, label }]) => {
      const color = workspaceColorFor(slug, colorOverrides)
      return {
        slug,
        label,
        css: color.css,
        colorIndex: color.index,
        count,
        awaiting,
      }
    })
    // Unassigned last; otherwise alphabetical by label for a stable order.
    .sort((a, b) => {
      if (a.slug === UNASSIGNED_SLUG) return 1
      if (b.slug === UNASSIGNED_SLUG) return -1
      return a.label.localeCompare(b.label)
    })

  const all: RailEntry = {
    slug: null,
    label: "All",
    css: undefined,
    colorIndex: undefined,
    count: scope.length,
    awaiting: allAwaiting,
  }
  return [all, ...projectChips]
}

/**
 * Re-order a section's rows so each child session sits directly under its
 * parent (parentSessionId lineage), depth-first, with `depth` set for the
 * indent. A row whose parent is absent from THIS bucket is a root at depth 0 —
 * no session is dropped and no cross-section parent is invented (a parent and
 * child can legitimately fall in different attention sections). Sibling and
 * root order is the incoming (already recency-sorted) order. Mirrors the
 * tree's `buildSessionTree` parent/child nesting, flattened for the flat
 * section list. A parentSessionId cycle can't loop: a node is only ever
 * reached once because it's either a root or exactly one parent's child.
 */
export function nestByLineage(rows: readonly WebviewRow[]): WebviewRow[] {
  const byId = new Map(rows.map(r => [r.id, r]))
  const childrenOf = new Map<string, WebviewRow[]>()
  const roots: WebviewRow[] = []
  for (const row of rows) {
    const parentId = row.session.parentSessionId
    if (parentId && parentId !== row.id && byId.has(parentId)) {
      const bucket = childrenOf.get(parentId)
      if (bucket) bucket.push(row)
      else childrenOf.set(parentId, [row])
    } else {
      roots.push(row)
    }
  }
  const out: WebviewRow[] = []
  const walk = (row: WebviewRow, depth: number): void => {
    out.push(row.depth === depth ? row : { ...row, depth })
    for (const child of childrenOf.get(row.id) ?? []) walk(child, depth + 1)
  }
  for (const root of roots) walk(root, 0)
  return out
}

/**
 * Rolled-up state for one row's rendered subtree — used when a row with
 * nested children is collapsed, so its status dot still reflects the
 * busiest state hiding underneath it. Operates on a single group's
 * depth-ordered row array (the output of {@link nestByLineage}): a row's
 * descendants are the contiguous run of immediately-following rows whose
 * `depth` is strictly greater than the row's own, ending at the first row
 * whose depth is `<=` it.
 */
export interface SubtreeRollup {
  /** True when `rows[rootIndex]` has at least one nested descendant in this list — the triangle only renders when this is true. */
  hasChildren: boolean
  /** The busiest {@link WebviewRowStatus} across the row itself and its full descendant subtree. */
  status: WebviewRowStatus
}

/** Compute {@link SubtreeRollup} for `rows[rootIndex]` within one group's depth-ordered row array. */
export function subtreeRollup(rows: readonly WebviewRow[], rootIndex: number): SubtreeRollup {
  const root = rows[rootIndex]!
  let status = root.status
  let hasChildren = false
  for (let i = rootIndex + 1; i < rows.length; i++) {
    const row = rows[i]!
    if (row.depth <= root.depth) break
    hasChildren = true
    status = busierRowStatus(status, row.status)
  }
  return { hasChildren, status }
}

// ─── Mission view (focus mode) ──────────────────────────────────────────────
// The attention sections bucket a row by its OWN status, so a child session
// that exits drops out of its parent's subtree and reappears flat in
// "Earlier" — the lineage is lost exactly when a post-mortem needs it. The
// focus mode renders ONE root session's whole tree instead, every status
// included, sections suspended. "Mission" here is only the view's LABEL —
// never an id, never a record.

/**
 * The whole tree under `rootId`, root first, then depth-first in the same
 * order {@link nestByLineage} produces — regardless of which attention
 * section each row's own status would bucket into. Terminated child sessions
 * (done/stopped/failed/archived) are included, not filtered: keeping the dead
 * children visible under their parent is the point. An unknown `rootId`
 * yields an empty list, not a throw.
 */
export function focusTreeRows(rows: readonly WebviewRow[], rootId: string): WebviewRow[] {
  const root = rows.find(r => r.id === rootId)
  if (!root) return []
  const byId = new Map(rows.map(r => [r.id, r]))
  const childrenOf = new Map<string, WebviewRow[]>()
  for (const row of rows) {
    const parentId = row.session.parentSessionId
    if (!parentId || parentId === row.id || !byId.has(parentId)) continue
    const bucket = childrenOf.get(parentId)
    if (bucket) bucket.push(row)
    else childrenOf.set(parentId, [row])
  }
  const out: WebviewRow[] = []
  const walked = new Set<string>([rootId]) // a lineage cycle can't loop the walk
  const walk = (row: WebviewRow, depth: number): void => {
    out.push(row.depth === depth ? row : { ...row, depth })
    for (const child of childrenOf.get(row.id) ?? []) {
      if (walked.has(child.id)) continue
      walked.add(child.id)
      walk(child, depth + 1)
    }
  }
  walk(root, 0)
  return out
}

/** Per-status breakdown for one mission view's header — see {@link missionCountsText}. */
export interface MissionSummary {
  /** The focused root session's id. */
  rootId: string
  /** The focused root row's display name. */
  rootLabel: string
  /** Total rows in the tree (the root included). */
  total: number
  /** Per-status counts across the tree ({@link missionCountsText} skips the zeros). */
  byStatus: Readonly<Record<WebviewRowStatus, number>>
}

/**
 * Summarize a focused tree for its header — the panel renders
 * {@link missionCountsText}'s output verbatim and never recomputes anything.
 * Undefined for an empty tree.
 */
export function missionSummaryFor(tree: readonly WebviewRow[]): MissionSummary | undefined {
  const root = tree[0]
  if (!root) return undefined
  const byStatus = Object.fromEntries(ALL_ROW_STATUSES.map(st => [st, 0])) as Record<WebviewRowStatus, number>
  for (const row of tree) byStatus[row.status] += 1
  return { rootId: root.id, rootLabel: root.name, total: tree.length, byStatus }
}

/**
 * The mission header's count line, e.g. "7 sessions · 2 running · 4 done ·
 * 1 failed" — fixed display order (live states first, done before the other
 * terminals), zero-count statuses omitted, singular handled ("1 session").
 */
export function missionCountsText(summary: MissionSummary): string {
  const order: readonly WebviewRowStatus[] = [
    "working",
    "starting",
    "delegating",
    "waiting-passive",
    "awaiting",
    "stalled",
    "errored-turn",
    "bg-unwatched",
    "parked",
    "idle-awaiting",
    "idle",
    "done",
    "stopped",
    "failed",
  ]
  const parts = [`${summary.total} session${summary.total === 1 ? "" : "s"}`]
  for (const status of order) {
    const n = summary.byStatus[status]
    if (n > 0) parts.push(`${n} ${ROW_STATUS_LABELS[status]}`)
  }
  return parts.join(" · ")
}

/** Everything the panel needs to paint the mission view — see {@link buildFocusViewModel}. */
export interface FocusViewModel {
  summary: MissionSummary
  /** Pre-rendered count line for the header ({@link missionCountsText}). */
  countsText: string
  /** The whole tree, depth-first, root at depth 0 — every status included. */
  rows: WebviewRow[]
}

/**
 * The mission view's model: the SAME row pool the sectioned list renders
 * from ({@link buildRowPool}), refocused on one root session's whole tree.
 * Deliberately ignores the lane/project/search axes — a focus drill-in shows
 * the tree, not the current filter. Undefined when `rootId` is not in the
 * loaded pool (the panel then drops out of focus rather than painting a
 * phantom tree).
 */
export function buildFocusViewModel(
  sessions: readonly SessionSummary[],
  workspaces: WorkspacesConfig,
  opts: BuildSessionsWebviewModelOptions,
  rootId: string,
): FocusViewModel | undefined {
  const pool = buildRowPool(sessions, workspaces, opts)
  const tree = focusTreeRows(pool, rootId)
  const summary = missionSummaryFor(tree)
  if (!summary) return undefined
  return { summary, countsText: missionCountsText(summary), rows: tree }
}

function buildSections(rows: readonly WebviewRow[]): WebviewGroup[] {
  const byKey = new Map<SectionKey, WebviewRow[]>()
  for (const row of rows) {
    const key = sectionOf(row.status)
    const bucket = byKey.get(key)
    if (bucket) bucket.push(row)
    else byKey.set(key, [row])
  }
  const groups: WebviewGroup[] = []
  for (const key of SECTION_ORDER) {
    const bucket = byKey.get(key)
    if (bucket && bucket.length > 0) {
      // Stack subagents under their spawner within the section.
      groups.push({ key, label: SECTION_LABELS[key], hint: SECTION_HINTS[key], rows: nestByLineage(bucket) })
    }
  }
  return groups
}

function buildAutoGroups(rows: readonly WebviewRow[]): WebviewGroup[] {
  const byKind = new Map<AutoGroupKind, WebviewRow[]>()
  for (const row of rows) {
    const kind = autoGroupOf(row.session)
    if (!kind) continue
    const bucket = byKind.get(kind)
    if (bucket) bucket.push(row)
    else byKind.set(kind, [row])
  }
  const groups: WebviewGroup[] = []
  for (const kind of AUTO_GROUP_ORDER) {
    const bucket = byKind.get(kind)
    if (!bucket || bucket.length === 0) continue
    const rendered = kind === "cron" ? collapseCronRuns(bucket) : bucket
    groups.push({ key: kind, label: AUTO_GROUP_LABELS[kind], hint: undefined, rows: rendered })
  }
  return groups
}

/** The footer's count line: "50 of 283 loaded" when unfiltered, "3 of 50 shown" when a filter narrows the set. */
export function summaryTextFor(model: SessionsWebviewModel, filterActive: boolean): string {
  if (filterActive) return `${model.shownCount} of ${model.loadedCount} shown`
  return `${model.loadedCount} of ${model.serverTotal} loaded`
}
