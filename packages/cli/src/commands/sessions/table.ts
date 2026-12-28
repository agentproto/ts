/**
 * Session-list table rendering for `agentproto sessions`: the flat table,
 * the `--fields` projected table, the STATUS/presence badges, the
 * terminal-session markers and the watch-list key decoder. Moved verbatim
 * out of `../sessions.ts`, which re-exports the public names.
 */
import { basename } from "node:path"
import {
  countSessions,
  fineStatusFor,
  presenceOf,
  type SessionFineStatus,
  type SessionStatusInput,
} from "@agentproto/runtime/session-status"
import type { SessionDescriptor, SessionSpeed } from "@agentproto/runtime"
import { launchedByOf, launchedByText } from "@agentproto/runtime"
import { formatTokensPerSec, humaniseDelta } from "../_daemon-helpers.js"

/** Wide enough for a realistic branch-shaped worktree name
 *  (`session-worktree-identity`, 25) without letting one outlier push COMMAND
 *  off the terminal. The column sizes to its widest row, so this is only a
 *  ceiling, not the usual width. */
const WORKTREE_COL_MAX = 32

/** A session's worktree as a table cell: the leaf directory name, which is
 *  what identifies a worktree to a human (`session-worktree-identity`) —
 *  the full path and the generation id are in the DETAIL pane and `--json`.
 *  See `SessionDescriptor.worktreePath`. */
function worktreeCell(s: SessionDescriptor): string {
  return s.worktreePath ? truncate(basename(s.worktreePath), WORKTREE_COL_MAX) : "—"
}

/** A list row: the descriptor plus the daemon's derived throughput block.
 *  `speed` is not a descriptor field — it rides on the row the daemon
 *  serves (see `session_list` / `GET /sessions`). */
export type SessionRow = SessionDescriptor & { speed?: SessionSpeed }

/** OUT/S column cell — the measured generation rate, or blank when the
 *  session reports no timing counters. */
function outPerSecCell(s: SessionRow): string {
  const rate = s.speed?.outputTokensPerSec
  return rate === undefined ? "" : formatTokensPerSec(rate)
}

/** QUEUED column cell — "N queued", or blank when nothing is waiting. */
function queuedCell(s: SessionDescriptor): string {
  const n = s.queuedPrompts ?? 0
  return n > 0 ? `${n} queued` : ""
}

/** Ceiling for the LAUNCHED BY cell: long parent ids and labels must not
 *  push COMMAND off the terminal. */
const LAUNCHED_BY_COL_MAX = 40

/** LAUNCHED BY column text: the derived "who launched this" text, with a
 *  parent's label resolved from the SAME list (only when that row is present
 *  and its label is non-empty). Empty when no provenance field is set. */
function launchedByCell(s: SessionDescriptor, rows: readonly SessionDescriptor[]): string {
  return launchedByText(launchedByOf(s), id => {
    const match = rows.find(r => r.id === id)
    return match?.label !== undefined && match.label !== "" ? match.label : undefined
  })
}

/** Pinned sessions first; within the pinned group, the daemon's stored
 *  `pinnedOrder` asc (missing `pinnedOrder` last — legacy rows keep their
 *  incoming relative order); the non-pinned group is untouched. A stable
 *  sort on these keys (`Array.prototype.sort` is guaranteed stable since
 *  ES2019). Exported for direct unit coverage. */
export function sortPinnedFirst<T extends SessionDescriptor>(rows: readonly T[]): T[] {
  return rows
    .slice()
    .sort((a: T, b: T) => {
      const ap = a.pinned === true
      const bp = b.pinned === true
      if (ap !== bp) return ap ? -1 : 1
      if (!ap) return 0
      const ao = a.pinnedOrder ?? Number.POSITIVE_INFINITY
      const bo = b.pinnedOrder ?? Number.POSITIVE_INFINITY
      return ao - bo
    })
}

/** `--fields a,b,c` → ["a","b","c"]; blanks dropped, repeats collapsed. */
export function parseFieldList(raw: string | undefined): string[] {
  const names = (raw ?? "")
    .split(",")
    .map(s => s.trim())
    .filter(s => s.length > 0)
  return [...new Set(names)]
}

function projectedCell(value: unknown): string {
  if (value === undefined || value === null) return "-"
  if (typeof value === "object") return JSON.stringify(value)
  return String(value)
}

/** Plain table for rows the daemon projected with `?fields=`: exactly the
 *  requested columns in the requested order. Projected rows are not full
 *  `SessionDescriptor`s, so `printTable` can't render them. */
export function printProjectedTable(rows: readonly Record<string, unknown>[], fields: readonly string[]): void {
  if (rows.length === 0) {
    process.stdout.write("No sessions.\n")
    return
  }
  const cells = rows.map(r => fields.map(f => projectedCell(r[f])))
  const widths = fields.map((f, i) => Math.max(f.length, ...cells.map(c => c[i]!.length)))
  const line = (parts: readonly string[]): string =>
    parts
      .map((p, i) => pad(p, widths[i]!))
      .join("  ")
      .trimEnd()
  process.stdout.write(`\x1b[2m${line(fields.map(f => f.toUpperCase()))}\x1b[0m\n`)
  for (const c of cells) process.stdout.write(line(c) + "\n")
}

export function printTable(rows: SessionRow[], attentionDelaySec?: number): void {
  if (rows.length === 0) {
    process.stdout.write("No sessions.\n")
    return
  }
  // Pinned sessions surface at the top of the table — see sortPinnedFirst.
  const sorted = sortPinnedFirst(rows)
  // The WORKTREE column earns its width only when something is actually in a
  // worktree — a column of em-dashes is noise for the (common) case of a
  // daemon whose sessions all run in plain checkouts.
  const showWorktree = sorted.some(r => r.worktreePath !== undefined)
  // A session is only "N queued"-worthy once something actually sits in its
  // prompt FIFO — a column of dashes is noise for the common no-queue case.
  const showQueued = sorted.some(r => (r.queuedPrompts ?? 0) > 0)
  // LAUNCHED BY earns its width only when some row actually names a launcher
  // (parent, caller, operator or origin): otherwise the table stays exactly
  // what it was before the column existed.
  const launchedByTexts = sorted.map(r => launchedByCell(r, sorted))
  // OUT/S earns its width only when some row carries a measured generation
  // rate: a column of dashes is noise for a daemon that never timed a turn.
  const outPerSecTexts = sorted.map(outPerSecCell)
  const showOutPerSec = outPerSecTexts.some(t => t !== "")
  const showLaunchedBy = launchedByTexts.some(t => t !== "")
  const widths = {
    pin: 3,
    id: Math.max(...sorted.map(r => r.id.length), 4),
    kind: Math.max(...sorted.map(r => r.kind.length), 4),
    workspace: Math.max(...sorted.map(r => r.workspaceSlug.length), 9),
    worktree: Math.max(...sorted.map(r => worktreeCell(r).length), 8),
    queued: showQueued ? Math.max(...sorted.map(r => queuedCell(r).length), 6) : 0,
    status: Math.max(...sorted.map(r => statusLabel(r, attentionDelaySec).length), 8),
    age: 8,
    outPerSec: showOutPerSec
      ? Math.max("OUT/S".length, ...outPerSecTexts.map(t => (t !== "" ? t : "-").length))
      : 0,
    launchedBy: showLaunchedBy
      ? Math.max(
          "LAUNCHED BY".length,
          ...launchedByTexts.map(t => (t !== "" ? truncate(t, LAUNCHED_BY_COL_MAX) : "-").length),
        )
      : 0,
  }
  const header =
    pad("PIN", widths.pin) +
    "  " +
    pad("ID", widths.id) +
    "  " +
    pad("KIND", widths.kind) +
    "  " +
    pad("WORKSPACE", widths.workspace) +
    "  " +
    (showWorktree ? pad("WORKTREE", widths.worktree) + "  " : "") +
    (showQueued ? pad("QUEUED", widths.queued) + "  " : "") +
    (showOutPerSec ? padL("OUT/S", widths.outPerSec) + "  " : "") +
    pad("STATUS", widths.status) +
    "  " +
    pad("AGE", widths.age) +
    "  " +
    (showLaunchedBy ? pad("LAUNCHED BY", widths.launchedBy) + "  " : "") +
    "COMMAND"
  process.stdout.write(`\x1b[2m${header}\x1b[0m\n`)
  const now = Date.now()
  for (const [i, r] of sorted.entries()) {
    const age = humaniseDelta(now - new Date(r.startedAt).getTime())
    const tone = statusColour(r, attentionDelaySec)
    const launchedBy = launchedByTexts[i]!
    process.stdout.write(
      pad(r.pinned === true ? "●" : "", widths.pin) +
        "  " +
        pad(r.id, widths.id) +
        "  " +
        pad(terminalKindMark(r) || r.kind, widths.kind) +
        "  " +
        pad(r.workspaceSlug, widths.workspace) +
        "  " +
        (showWorktree ? pad(worktreeCell(r), widths.worktree) + "  " : "") +
        (showQueued ? `\x1b[33m${pad(queuedCell(r), widths.queued)}\x1b[0m  ` : "") +
        (showOutPerSec
          ? padL(outPerSecTexts[i] !== "" ? outPerSecTexts[i]! : "-", widths.outPerSec) + "  "
          : "") +
        `${tone}${pad(statusLabel(r, attentionDelaySec), widths.status)}\x1b[0m` +
        "  " +
        pad(age, widths.age) +
        "  " +
        (showLaunchedBy
          ? pad(launchedBy !== "" ? truncate(launchedBy, LAUNCHED_BY_COL_MAX) : "-", widths.launchedBy) + "  "
          : "") +
        truncate(r.command, 60) +
        "\n"
    )
  }
  process.stdout.write(`\x1b[2m${totalsLine(sorted, attentionDelaySec)}\x1b[0m\n`)
}

/** True when the descriptor claims `status: "running"` but the underlying
 *  OS process is confirmed gone (`processAlive` computed fresh from the pid
 *  at read time — see `stampProcessAlive` in runtime/sessions.ts). Happens
 *  when a daemon restart reaps the child without the registry catching up;
 *  surfaced distinctly everywhere status is rendered so it never reads as a
 *  healthy session. */
export function isStaleRunning(
  s: { status?: string; processAlive?: boolean },
): boolean {
  return s.status === "running" && s.processAlive === false
}

/** Single-character badge for the session's presence state, driven by the
 *  shared dashboard classifier (`presenceFor` in @agentproto/runtime/session-
 *  presence) — the SAME source the VS Code tree/panel render from, so the two
 *  can no longer drift. Busy/just-finished → ● (running), active children or
 *  background tasks pending → ◐ (tending), something waiting on the human →
 *  ?/! / ✗ (attention), nothing → ○ (quiet). Plus the stale-running ⚠ which
 *  is purely a dead-pid lifecycle flag the classifier doesn't know about.
 *
 *  Empty string for a terminal (non-running) session — the STATUS column shows
 *  the raw `status` word for those instead.
 */
export type PresenceRenderSession = SessionStatusInput & {
  /** Overflow count of waits beyond `waitingOn` (see `SessionDescriptor`). */
  waitingOnMore?: number
  /** Worktree-provisioning progress of a `starting` row (daemon-wide
   *  provisioning queue) — see `SessionDescriptor.provisioning`. */
  provisioning?: {
    state: "queued" | "running"
    position?: number
    phase?: string
    startedAt?: string
  }
}

/** Short provisioning suffix for a `starting` row: `queued #2` while waiting
 *  for a heavy-phase slot, else the phase it is executing (`deps`). Empty when
 *  the row carries no provisioning info. */
export function provisioningLabel(p: PresenceRenderSession["provisioning"]): string {
  if (!p) return ""
  if (p.state === "queued") return p.position !== undefined ? `queued #${p.position}` : "queued"
  return p.phase ?? "provisioning"
}

export function statusBadge(
  s: PresenceRenderSession,
  attentionDelaySec?: number,
): string {
  if (isStaleRunning(s)) return "⚠" // ⚠ — running, but the pid is dead
  if (s.status !== "running" && s.status !== "starting") return ""
  const fine = fineStatusFor(s, { attentionDelaySec })
  switch (fine) {
    case "working":
    case "starting":
      return "●" // ● — turning, or just finished (inside the grace window)
    case "delegating":
    case "waiting-passive":
    case "parked":
      return "◐" // ◐ — idle, but sub-agents or a pending wake-up carry it on
    case "bg-unwatched":
      return "◌" // ◌ — background work started, nothing will wake the session
    case "idle-awaiting":
      return "?" // ? — idle and flagged as awaiting input, no question to answer
    case "awaiting":
      return s.awaitingPermission ? "!" : "?" // ! held permission, ? blocked on the user
    case "errored-turn":
      return "✗" // ✗ — last turn failed in-band
    case "stalled":
    case "failed":
      return "!" // colour carries the warning
    case "stopped":
    case "done":
    case "idle":
      return "○" // ○ — parked, nothing new
  }
}

/** "waits: <first label>" (plus " +N" for the rest) for a session with
 *  passive waits, else "". Reads the daemon-stamped `waitingOn` and
 *  `waitingOnMore`. A `supervisor` entry is left out: it means someone waits
 *  on THIS session (the classifier reads it as parked), not that it waits.
 *  Broad entries stay listed, as the classifier keeps them for display. */
export function waitSuffix(s: PresenceRenderSession): string {
  const refs = (s.waitingOn ?? []).filter(w => w.kind !== "supervisor")
  if (refs.length === 0) return ""
  const first = refs[0]!
  const label = first.label ?? first.kind
  const more = refs.length - 1 + (s.waitingOnMore ?? 0)
  return more > 0 ? `waits: ${label} +${more}` : `waits: ${label}`
}

const FINE_WORD: Partial<Record<SessionFineStatus, string>> = {
  stalled: "stalled",
  "idle-awaiting": "idle-awaiting",
  "bg-unwatched": "bg-unwatched",
}

/** One-line totals for a set of rows, straight from `countSessions`. */
export function totalsLine(
  rows: ReadonlyArray<SessionDescriptor>,
  attentionDelaySec?: number,
): string {
  const counts = countSessions(rows, { attentionDelaySec })
  const parts = (Object.entries(counts.byFine) as Array<[SessionFineStatus, number]>)
    .filter(([, n]) => n > 0)
    .map(([fine, n]) => `${n} ${fine}`)
  const head = `${counts.total} ${counts.total === 1 ? "session" : "sessions"}`
  return parts.length > 0 ? `${head} · ${parts.join(" · ")}` : head
}

/** STATUS column/field text — presence badge for a live session, else the
 *  raw lifecycle `status` word for a terminal one. */
export function statusLabel(
  s: PresenceRenderSession,
  attentionDelaySec?: number,
): string {
  if (s.status !== "running" && s.status !== "starting") return s.status ?? ""
  if (s.status === "starting" && s.provisioning) {
    return `starting ${provisioningLabel(s.provisioning)}`
  }
  const badge = statusBadge(s, attentionDelaySec)
  const word = FINE_WORD[fineStatusFor(s, { attentionDelaySec })]
  const wait = waitSuffix(s)
  const base = badge ? `${s.status} ${badge}` : s.status ?? ""
  return [base, word, wait].filter(Boolean).join(" ")
}

export function statusColour(
  s: PresenceRenderSession,
  attentionDelaySec?: number,
): string {
  if (isStaleRunning(s)) return "\x1b[33m" // amber — "running" contradicted by a dead pid
  if (s.status !== "running") {
    switch (s.status) {
      case "starting":
        return "\x1b[33m" // yellow
      case "exited":
        return "\x1b[2m" // dim
      case "killed":
      case "error":
        return "\x1b[31m" // red
      default:
        return ""
    }
  }
  // Live agent-cli session (status stays "running" across turns) — colour by
  // the presence axis, so a parked session reads grey, not healthy-green.
  switch (presenceOf(fineStatusFor(s, { attentionDelaySec }))) {
    case "running":
    case "tending":
      return "\x1b[32m" // green — in motion, leave alone
    case "attention":
      return "\x1b[33m" // amber — needs a look
    case "quiet":
      return "\x1b[2m" // dim — parked, nothing new
    default:
      return ""
  }
}

/** True when a session carries a real PTY — the `kind: "terminal"`,
 *  `pty: true` case that must surface in the list as an attachable
 *  interactive terminal rather than a bare row. `pty` is the stronger
 *  signal (it's what actually selects the WS pty transport), so either
 *  flag marks it. */
export function isTerminalSession(
  s: Pick<SessionDescriptor, "kind" | "pty">,
): boolean {
  return s.kind === "terminal" || s.pty === true
}

/** Row label for the interactive lists: a human-given `name` outranks
 *  everything; a terminal session with no name is labelled by the
 *  command it actually ran (`claude --resume …`) instead of its opaque
 *  id — which is what makes supervisors launched via `claude --resume`
 *  recognisable at a glance. Anything else falls back to the id. */
export function sessionRowLabel(
  s: Pick<SessionDescriptor, "kind" | "pty" | "name" | "command" | "id">,
): string {
  if (s.name) return s.name
  if (isTerminalSession(s) && s.command) return s.command
  return s.id
}

/** Simplest possible rendering of the "Terminal"/"PTY" identification
 *  for the flat tables — a short, sharply visible marker for terminal
 *  sessions, empty for the agent-cli rows that show a KIND column
 *  already. Returns plain ASCII (no colour) so it composes with the
 *  caller's own wrapping. */
export function terminalKindMark(
  s: Pick<SessionDescriptor, "kind" | "pty">,
): string {
  if (isTerminalSession(s)) return s.pty ? "PTY" : "TERM"
  return ""
}

/** Which attach transport a session needs. Enter routes to the same
 *  `runAttach` for every kind; this is the pure decision that makes a
 *  `kind: "terminal", pty: true` session land on the interactive PTY
 *  attach (WS /sessions/:id/pty) instead of the line-based SSE stream.
 *  Exported so the "Enter on terminal attaches the PTY" behaviour is
 *  unit-testable without driving a terminal. */
export function attachMode(
  s: Pick<SessionDescriptor, "pty">,
): "pty" | "sse" {
  return s.pty === true ? "pty" : "sse"
}

/** Normalised action decoded from a single watch-list keypress. Both
 *  watch loops (the 3-pane `--watch` and the flat `--simple`) share it
 *  so the touch→action mapping (Enter = attach, `s` = story, …) is one
 *  tested source of truth instead of two hand-rolled if-chains.
 *
 *  Enter is decoded to `{ kind: "attach" }` unconditionally — the
 *  terminal-vs-agent-cli split happens downstream in `attachMode`/
 *  `runAttach`, which is what makes Enter on a `kind: "terminal"`
 *  session open the PTY directly.
 */
export type WatchKeyAction =
  | { kind: "up" }
  | { kind: "down" }
  | { kind: "attach" }
  | { kind: "story" }
  | { kind: "mirror" }
  | { kind: "restart" }
  | { kind: "kill" }
  | { kind: "forget" }
  | { kind: "refresh" }
  | { kind: "quit" }
  | null

/** Decode a single-char (or single arrow-sequence) keypress into a
 *  `WatchKeyAction`. Returns null for anything unrecognised — callers
 *  silently discard it. Ctrl-C (`\x03`) and `q` both quit. */
export function decodeWatchKey(key: string): WatchKeyAction {
  switch (key) {
    case "\x1b[A":
    case "k":
      return { kind: "up" }
    case "\x1b[B":
    case "j":
      return { kind: "down" }
    case "\r":
    case "\n":
      return { kind: "attach" }
    case "s":
      return { kind: "story" }
    case "m":
      return { kind: "mirror" }
    case "R":
      return { kind: "restart" }
    case "K":
      return { kind: "kill" }
    case "d":
      return { kind: "forget" }
    case "r":
      return { kind: "refresh" }
    case "q":
    case "\x03":
      return { kind: "quit" }
    default:
      return null
  }
}

export function pad(s: string, n: number): string {
  if (s.length >= n) return s
  return s + " ".repeat(n - s.length)
}

/** Right-aligned pad, for a numeric column: a rate reads down a column when
 *  its last digit lines up, so OUT/S pads on the left where every text cell
 *  pads on the right. */
function padL(s: string, n: number): string {
  if (s.length >= n) return s
  return " ".repeat(n - s.length) + s
}

export function truncate(s: string, n: number): string {
  if (s.length <= n) return s
  return s.slice(0, n - 1) + "…"
}
