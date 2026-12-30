/**
 * Conversation turns of every session that carried a label, over a period.
 *
 * `transcript_read` / `transcript_search` start from ONE session and walk its
 * restart lineage. A long-lived labelled agent is carried by many sessions
 * that no lineage link joins, so this module reads by LABEL instead: it finds
 * every session (live, ended or cold) that carried the label, and yields the
 * conversation as plain turns, whatever the harness. The only source is the
 * daemon's own `events.jsonl` (same record kinds for every harness), never a
 * harness's native transcript.
 *
 * Turns:
 *   - `user`: the raw text of a `user-prompt` record, untouched.
 *   - `assistant`: the FINAL answer of a turn only, the text after the last
 *     tool activity (same rule as the registry's `lastAssistantText`, which a
 *     tool call seals). Tool calls/results, thoughts, notices and system
 *     prompts are never turns.
 *
 * Identity: `(sessionId, seq)`. A user turn takes the seq of its prompt
 * record. An assistant turn takes the seq of the FIRST record of the turn's
 * assistant activity, which never changes once written, so a turn that was
 * read while still running (`open: true`) keeps the same identity when it is
 * read again finished. One turn gives ONE final answer: a user prompt recorded
 * while the turn runs (steered or queued) is its own user turn and does not
 * end it. A turn ends at its `turn-end` record, at the crash-resume notice, or
 * at the end of a dead session's file. The final answer is the text after the
 * last tool activity; when the turn ended right after tool activity the text
 * is intermediate and the turn carries `final: false`.
 *
 * Order: sessions by (startedAt, id), then file order. The cursor is a
 * position in that order, so a new session taking over the label sorts after
 * the cursor and is picked up by the next read.
 *
 * Open turns: a turn still running (its session is alive and the turn has no
 * end yet) stops reading ITS session only. It is returned with `open: true`,
 * after the closed turns, on the page that ends the read and only if there is
 * room (`waitingForOpenTurn` says it is pending either way). Closed turns alone
 * fill a page and decide `hasMore`, so a `while (hasMore)` loop always makes
 * progress. The cursor stays BEFORE the open turn (its session is kept in the
 * cursor), so the next read returns it again, finished (same identity), and the
 * final answer is never skipped.
 */

import { stat } from "node:fs/promises"

import { coldSessionRows, coldSessionRowsById, mayHoldRecordsSince } from "../sessions/cold-list.js"
import { mapSessionIndexBatches } from "../sessions/index-store.js"
import type { SessionDescriptor, SessionsRegistry } from "../sessions/types.js"
import { openEventRecords } from "./events-jsonl-reader.js"
import { buildTranscriptChain } from "./transcript-search.js"
import { sessionEventsPath } from "./transcript-writer.js"

export type ConversationRole = "user" | "assistant"

export interface ConversationTurn {
  sessionId: string
  /** Message identity with `sessionId`. Stable between two reads. */
  seq: number
  /** ISO timestamp of the identity record. */
  ts: string
  role: ConversationRole
  /** Full, untruncated text. */
  text: string
  /** The session's label. */
  label?: string
  harness?: string
  /** User turns: the prompt's provenance (`agent:<id>`, a schedule...), when recorded. */
  source?: string
  /** Assistant turn still running; read it again after the cursor. */
  open?: true
  /** `false` on an assistant turn whose text came BEFORE its last tool
   *  activity (it ended on a tool call): intermediate text, not an answer. */
  final?: false
  /** Resume token: "after this turn". Pass it as `cursor` to continue. */
  cursor: string
}

/** One session that may hold turns. */
export interface ConversationSource {
  id: string
  label?: string
  harness?: string
  startedAt: string
  /** Live process behind the row: its last turn may still be running. */
  alive?: boolean
  path: string
}

export interface ReadConversationOptions {
  sources: ConversationSource[]
  /** Inclusive lower bound, epoch ms. */
  sinceMs?: number
  /** Inclusive upper bound, epoch ms. */
  untilMs?: number
  roles?: readonly ConversationRole[]
  cursor?: string
  limit?: number
}

export interface ConversationPage {
  turns: ConversationTurn[]
  /** Pass back as `cursor` to read what comes after this page. A cursor
   *  belongs to the `roles` it was obtained with (another roles filter is
   *  refused) and to the window it was read with. */
  nextCursor?: string
  /** More closed turns can be read RIGHT NOW with `nextCursor`. Running turns
   *  never count, so a `while (hasMore)` loop ends. */
  hasMore: boolean
  /** A turn is still running: its final answer does not exist yet. It is
   *  returned last when there is room (`open: true`). `nextCursor` is before
   *  it; call again later and it comes back finished, under the same identity.
   *  Only set on the page that ends the read (`hasMore` false). */
  waitingForOpenTurn?: true
}

export const CONVERSATION_DEFAULT_LIMIT = 50
export const CONVERSATION_MAX_LIMIT = 500

/** Thrown for a malformed cursor (the HTTP route maps it to 400). */
export class InvalidConversationCursorError extends Error {
  constructor(message = "invalid cursor") {
    super(message)
    this.name = "InvalidConversationCursorError"
  }
}

/** A read position inside one session: records with seq above `q` remain, and
 *  user prompts with seq up to `u` were already delivered (a prompt recorded
 *  while a turn runs sits above the turn's start, so `q` alone cannot say). */
interface SessionPos {
  q: number
  u: number
}

interface Pos extends SessionPos {
  /** Session startedAt, epoch ms. */
  t: number
  i: string
}

/**
 * Cursor state: the FRONTIER (where the ordered read stopped) plus the
 * position of each LIVE session behind it, so a message written later in an
 * older session that shares the label is still found.
 */
interface CursorState {
  frontier?: Pos
  behind: Map<string, SessionPos>
  /** The roles filter the cursor was obtained with. */
  roles: string
}

/** `u`, `a` or `ua`: the canonical form of a roles filter. */
function rolesKey(roles: readonly ConversationRole[] | undefined): string {
  const r = roles ?? ["user", "assistant"]
  return (r.includes("user") ? "u" : "") + (r.includes("assistant") ? "a" : "")
}

function encodeCursor(state: CursorState): string {
  const f = state.frontier
  return Buffer.from(
    JSON.stringify([
      2,
      f ? [f.t, f.i, f.q, f.u] : 0,
      [...state.behind].map(([id, p]) => [id, p.q, p.u]),
      state.roles,
    ]),
    "utf8",
  ).toString("base64url")
}

export function decodeConversationCursor(raw: string): CursorState {
  try {
    const v = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown
    if (Array.isArray(v) && v[0] === 2 && Array.isArray(v[2]) && typeof v[3] === "string") {
      const num = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x)
      const f = v[1]
      const state: CursorState = { behind: new Map(), roles: v[3] }
      if (f !== 0) {
        if (!Array.isArray(f) || !num(f[0]) || typeof f[1] !== "string" || !num(f[2]) || !num(f[3])) throw new Error("bad")
        state.frontier = { t: f[0], i: f[1], q: f[2], u: f[3] }
      }
      for (const e of v[2] as unknown[]) {
        if (!Array.isArray(e) || typeof e[0] !== "string" || !num(e[1]) || !num(e[2])) throw new Error("bad")
        state.behind.set(e[0], { q: e[1], u: e[2] })
      }
      return state
    }
  } catch {
    // fall through
  }
  throw new InvalidConversationCursorError()
}

function startMs(source: ConversationSource): number {
  const t = Date.parse(source.startedAt)
  return Number.isNaN(t) ? 0 : t
}

function compareSources(a: ConversationSource, b: ConversationSource): number {
  const d = startMs(a) - startMs(b)
  if (d !== 0) return d
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

interface Item {
  /** Present when the item passes the window and role filters. */
  turn?: ConversationTurn
  /** Position to resume this session from once the item is consumed. */
  pos: SessionPos
  /** The session was read to its end (or to the window's end). */
  end?: true
  /** The session's last turn is still running: this is its last item, and
   *  `pos` is before that turn. */
  open?: true
}

interface PendingTurn {
  firstSeq: number
  firstTs: string
  text: string
  /** Tool activity came after the text: it is not a final answer. */
  sealed: boolean
}

function tsInWindow(ts: string, sinceMs: number | undefined, untilMs: number | undefined): boolean {
  const t = Date.parse(ts)
  if (Number.isNaN(t)) return true
  if (sinceMs !== undefined && t < sinceMs) return false
  if (untilMs !== undefined && t > untilMs) return false
  return true
}

/** The daemon notice written on an in-place revival of a session that died
 *  mid-turn (sessions.ts). A crash writes no `turn-end`; this is what marks
 *  the turn as over. */
const RESUME_AFTER_CRASH = "previous turn was interrupted"

/**
 * Stream one session's turns from `start`.
 *
 * A turn runs from its first assistant activity to the `turn-end` record (or
 * the crash-resume notice, or the end of a dead session's file). A user prompt
 * recorded in between (steered or queued) is returned as its own user turn and
 * does NOT end the turn.
 */
async function* sessionItems(
  source: ConversationSource,
  start: SessionPos,
  opts: ReadConversationOptions,
): AsyncGenerator<Item, void, undefined> {
  let records: AsyncGenerator<Record<string, unknown>, void, undefined>
  try {
    records = await openEventRecords(source.path, start.q)
  } catch {
    return
  }
  const wantUser = !opts.roles || opts.roles.includes("user")
  const wantAssistant = !opts.roles || opts.roles.includes("assistant")
  const base = {
    sessionId: source.id,
    ...(source.label !== undefined ? { label: source.label } : {}),
    ...(source.harness !== undefined ? { harness: source.harness } : {}),
  }

  let pending: PendingTurn | undefined
  let lastSeq = start.q
  let uMax = start.u
  let pastUntil = false

  const assistantTurn = (p: PendingTurn, open: boolean): ConversationTurn => ({
    ...base,
    seq: p.firstSeq,
    ts: p.firstTs,
    role: "assistant",
    text: p.text.trim(),
    ...(p.sealed ? { final: false as const } : {}),
    ...(open ? { open: true as const } : {}),
    cursor: "",
  })

  const closeTurn = (endSeq: number): Item => {
    const p = pending!
    pending = undefined
    const pos = { q: endSeq, u: uMax }
    if (!p.text.trim() || !wantAssistant || !tsInWindow(p.firstTs, opts.sinceMs, opts.untilMs)) return { pos }
    return { turn: assistantTurn(p, false), pos }
  }

  try {
    for await (const rec of records) {
      const seq = rec.seq as number
      const kind = typeof rec.kind === "string" ? rec.kind : ""
      const ts = typeof rec.ts === "string" ? rec.ts : ""
      if (kind === "user-prompt") {
        if (!pending && opts.untilMs !== undefined && ts && !tsInWindow(ts, undefined, opts.untilMs)) {
          yield { pos: { q: seq - 1, u: uMax }, end: true }
          return
        }
        if (pending && opts.untilMs !== undefined && ts && !tsInWindow(ts, undefined, opts.untilMs)) pastUntil = true
        const delivered = seq <= uMax
        uMax = Math.max(uMax, seq)
        // Resume position: before the running turn's first record when one is
        // pending (its text is not delivered yet), else right after the prompt.
        const pos = { q: pending ? pending.firstSeq - 1 : seq, u: uMax }
        const text = typeof rec.text === "string" ? rec.text : ""
        lastSeq = seq
        if (!delivered && wantUser && text && tsInWindow(ts, opts.sinceMs, opts.untilMs)) {
          yield {
            turn: {
              ...base,
              seq,
              ts,
              role: "user",
              text,
              ...(typeof rec.source === "string" ? { source: rec.source } : {}),
              cursor: "",
            },
            pos,
          }
        } else {
          yield { pos }
        }
        continue
      }
      if (kind === "text-delta" || kind === "tool-call" || kind === "tool-result" || kind === "thought") {
        if (!pending) pending = { firstSeq: seq, firstTs: ts, text: "", sealed: false }
        if (kind === "text-delta") {
          if (pending.sealed) {
            pending.text = ""
            pending.sealed = false
          }
          if (typeof rec.text === "string") pending.text += rec.text
        } else if (kind === "tool-call" || kind === "tool-result") {
          pending.sealed = true
        }
        lastSeq = seq
        continue
      }
      if (kind === "turn-end" || (kind === "notice" && typeof rec.text === "string" && rec.text.includes(RESUME_AFTER_CRASH))) {
        lastSeq = seq
        if (pending) {
          yield closeTurn(seq)
          if (pastUntil) {
            yield { pos: { q: seq, u: uMax }, end: true }
            return
          }
        }
        continue
      }
      lastSeq = seq
    }
  } finally {
    await records.return(undefined)
  }
  if (pending) {
    if (source.alive === true) {
      const p = pending
      // A running turn the caller does not want (roles, window) never blocks
      // the read: it is passed. A wanted one is returned (when it has text)
      // and the read stops there, the cursor staying before it.
      if (!wantAssistant || !tsInWindow(p.firstTs, opts.sinceMs, opts.untilMs)) {
        yield { pos: { q: lastSeq, u: uMax }, end: true }
        return
      }
      pending = undefined
      const pos = { q: p.firstSeq - 1, u: uMax }
      if (p.text.trim()) yield { turn: assistantTurn(p, true), pos, open: true }
      else yield { pos, open: true }
      return
    }
    yield closeTurn(lastSeq)
  }
  yield { pos: { q: lastSeq, u: uMax }, end: true }
}

/**
 * One page of turns across `opts.sources`, in (session start, id, file) order.
 * Sources that cannot hold anything in the window are skipped without being
 * opened; files are streamed, never loaded whole.
 */
export async function readConversationPage(opts: ReadConversationOptions): Promise<ConversationPage> {
  const limit = Math.max(1, Math.min(Math.floor(opts.limit ?? CONVERSATION_DEFAULT_LIMIT), CONVERSATION_MAX_LIMIT))
  const roles = rolesKey(opts.roles)
  const state: CursorState = opts.cursor ? decodeConversationCursor(opts.cursor) : { behind: new Map(), roles }
  if (state.roles !== roles) {
    throw new InvalidConversationCursorError("this cursor was obtained with a different `roles` filter; start again without it")
  }
  const from = state.frontier
  const turns: ConversationTurn[] = []
  /** Turns still running: held back, they never take a slot of the page. */
  const running: ConversationTurn[] = []
  let openSeen = false
  let hasMore = false
  const sources = [...opts.sources].sort(compareSources)

  outer: for (const source of sources) {
    const t = startMs(source)
    let start: SessionPos = { q: 0, u: 0 }
    let behindFrontier = false
    if (from) {
      if (t < from.t || (t === from.t && source.id < from.i)) {
        // An older session: read again only when it was live at the last read.
        const kept = state.behind.get(source.id)
        if (!kept) continue
        start = kept
        behindFrontier = true
      } else if (t === from.t && source.id === from.i) {
        start = { q: from.q, u: from.u }
      }
    }
    if (opts.untilMs !== undefined && t > opts.untilMs) continue
    let file: Awaited<ReturnType<typeof stat>>
    try {
      file = await stat(source.path)
    } catch {
      continue
    }
    // A file last written before the window cannot hold anything in it,
    // unless the row is live (its writer may be about to append).
    if (opts.sinceMs !== undefined && !mayHoldRecordsSince(file, opts.sinceMs) && source.alive !== true) continue
    for await (const item of sessionItems(source, start, opts)) {
      if (item.open) {
        // A running turn stops ITS session only. Its pre-turn position is kept
        // so the turn is read again, finished, under the same identity; the
        // other sessions go on.
        openSeen = true
        state.behind.set(source.id, item.pos)
        if (!behindFrontier) state.frontier = { t, i: source.id, ...item.pos }
        if (item.turn) running.push(item.turn)
        continue
      }
      if (item.turn) {
        if (turns.length >= limit) {
          hasMore = true
          break outer
        }
        turns.push(item.turn)
      }
      if (behindFrontier) {
        if (item.end && source.alive !== true) state.behind.delete(source.id)
        else state.behind.set(source.id, item.pos)
      } else {
        state.frontier = { t, i: source.id, ...item.pos }
        // The frontier moves on past a live session at the end of it: keep
        // its position, a later message in it must still be found.
        if (item.end) {
          if (source.alive === true) state.behind.set(source.id, item.pos)
          else state.behind.delete(source.id)
        }
      }
      if (item.turn) item.turn.cursor = encodeCursor(state)
    }
  }

  const nextCursor = state.frontier || state.behind.size > 0 ? encodeCursor(state) : undefined
  // Running turns come last, and only on the page that ends the read (so a
  // `while (hasMore)` loop always makes progress) and only if there is room.
  // Their cursor is the page's: the turn is read again from before it.
  const waiting = openSeen && !hasMore
  if (waiting) {
    for (const turn of running.slice(0, limit - turns.length)) {
      turn.cursor = nextCursor!
      turns.push(turn)
    }
  }

  return {
    turns,
    hasMore,
    ...(waiting ? { waitingForOpenTurn: true as const } : {}),
    ...(nextCursor !== undefined ? { nextCursor } : {}),
  }
}

// ── source resolution ────────────────────────────────────────────────

type SourceRow = Pick<SessionDescriptor, "id" | "label" | "startedAt" | "alive"> &
  Partial<Pick<SessionDescriptor, "harness" | "adapterSlug" | "eventsPath" | "resumedFrom" | "continuedFrom" | "succeeds">>

function toSource(row: SourceRow, baseDir: string | undefined): ConversationSource {
  const harness = row.harness ?? row.adapterSlug
  return {
    id: row.id,
    ...(row.label !== undefined ? { label: row.label } : {}),
    ...(harness !== undefined ? { harness } : {}),
    startedAt: row.startedAt,
    alive: row.alive,
    path: row.eventsPath ?? sessionEventsPath(row.id, baseDir),
  }
}

/** What a conversation read is about: every session of a label (optionally
 *  only those that may hold records since `sinceMs`), or one session and its
 *  lineage. */
export type ConversationRowsTarget = { label: string; sinceMs?: number } | { sessionId: string }

/**
 * The rows a conversation read needs: the registry's (archived included) plus
 * the cold sessions only the disk still knows, a registry row winning over a
 * disk row of the same id. Never one read per session of the store:
 *
 *  - by label, the cold rows come from the store's catalog, and only the ones
 *    carrying the label are `stat`-ed for `sinceMs`;
 *  - by session, only the session and the ancestors its lineage names are
 *    read from disk, one sidecar each.
 */
export async function conversationRows(
  registry: Pick<SessionsRegistry, "list" | "transcriptBaseDir">,
  target: ConversationRowsTarget,
): Promise<SessionDescriptor[]> {
  const rows = new Map<string, SessionDescriptor>()
  for (const row of registry.list({ includeArchived: true, includeCold: true })) rows.set(row.id, row)
  const baseDir = registry.transcriptBaseDir
  if ("label" in target) {
    const labelled = (await coldSessionRows(baseDir)).filter(row => row.label === target.label && !rows.has(row.id))
    const since = target.sinceMs
    if (since === undefined) return [...labelled, ...rows.values()]
    // No transcript, or none written since the window start: nothing to read.
    const recent = await mapSessionIndexBatches(labelled, row =>
      stat(sessionEventsPath(row.id, baseDir)).then(file => mayHoldRecordsSince(file, since), () => false),
    )
    return [...labelled.filter((_, i) => recent[i]), ...rows.values()]
  }
  // Walk the lineage over what is held, reading from disk only the ids the
  // walk reaches and the registry does not hold, until nothing new appears.
  const tried = new Set<string>()
  for (;;) {
    const missing = buildTranscriptChain(target.sessionId, id => rows.get(id))
      .map(node => node.sessionId)
      .filter(id => !rows.has(id) && !tried.has(id))
    if (missing.length === 0) break
    for (const id of missing) tried.add(id)
    for (const row of await coldSessionRowsById(missing, baseDir)) rows.set(row.id, row)
  }
  return [...rows.values()]
}

/** Every session that carries `label` (exact match), live, ended or cold. */
export function sourcesForLabel(rows: readonly SourceRow[], label: string, baseDir?: string): ConversationSource[] {
  return rows.filter(r => r.label === label).map(r => toSource(r, baseDir)).sort(compareSources)
}

/**
 * A session and its restart lineage. An ancestor whose descriptor is gone but
 * whose events.jsonl may still be on disk is kept (like the excerpt path); one
 * with no file reads as nothing.
 */
export function sourcesForSession(rows: readonly SourceRow[], sessionId: string, baseDir?: string): ConversationSource[] {
  const byId = new Map(rows.map(r => [r.id, r]))
  const chain = buildTranscriptChain(sessionId, id => byId.get(id)).map(node => {
    const row = byId.get(node.sessionId)
    return row
      ? toSource(row, baseDir)
      : { id: node.sessionId, startedAt: "", path: sessionEventsPath(node.sessionId, baseDir) }
  })
  // Same order the reader emits turns in, so `sessions` lists ids the way they read.
  return chain.sort(compareSources)
}

/**
 * The argument rules of conversation mode, shared by the MCP tool and the HTTP
 * route so the two surfaces agree. Returns an error message, or undefined.
 */
export function conversationArgsError(args: {
  label?: string
  sessionRef?: string
  sinceMs?: number
  untilMs?: number
  query?: string
  seqSince?: number
}): string | undefined {
  if (args.label !== undefined && args.sessionRef !== undefined) return "give `label` or a session reference, not both"
  if (args.query !== undefined) return "`query` is not supported in conversation mode (it filters excerpts, not turns)"
  if (args.seqSince !== undefined) return "`since` is a sequence number for excerpts: use `fromTime` in conversation mode"
  if (args.sinceMs !== undefined && args.untilMs !== undefined && args.sinceMs > args.untilMs) {
    return "the window is reversed: the start is after the end"
  }
  return undefined
}

const AGE_RE = /^(\d+(?:\.\d+)?)\s*(s|m|h|d|w)$/i
const AGE_UNIT_MS: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }

/**
 * An instant given as an ISO date or as an age (`72h`, `30m`, `7d`) before
 * `now`. `undefined` when it is neither.
 */
export function parseTimeBound(value: string, now: number = Date.now()): number | undefined {
  const v = value.trim()
  const age = AGE_RE.exec(v)
  if (age) {
    const t = now - Number(age[1]) * AGE_UNIT_MS[age[2]!.toLowerCase()]!
    // A huge digit string overflows to -Infinity (the whole history): not a date.
    return Number.isFinite(t) && !Number.isNaN(new Date(t).getTime()) ? t : undefined
  }
  if (!/^\d{4}-\d{2}-\d{2}/.test(v)) return undefined
  const t = Date.parse(v)
  return Number.isNaN(t) ? undefined : t
}
