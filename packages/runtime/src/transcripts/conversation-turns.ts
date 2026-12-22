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
 * read again finished.
 *
 * Order: sessions by (startedAt, id), then file order. The cursor is a
 * position in that order, so a new session taking over the label sorts after
 * the cursor and is picked up by the next read.
 *
 * Open turns: a page never reads past a turn still running (its session is
 * alive and the turn has no end yet). The turn is returned with `open: true`
 * and the cursor stays BEFORE it, so the next read returns it again, finished
 * (same identity), and the final answer is never skipped.
 */

import { stat } from "node:fs/promises"

import { coldSessionRows } from "../sessions/cold-list.js"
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
  /** Pass back as `cursor` to read what comes after this page. */
  nextCursor?: string
  hasMore: boolean
}

export const CONVERSATION_DEFAULT_LIMIT = 50
export const CONVERSATION_MAX_LIMIT = 500

/** Thrown for a malformed cursor (the HTTP route maps it to 400). */
export class InvalidConversationCursorError extends Error {
  constructor() {
    super("invalid cursor")
    this.name = "InvalidConversationCursorError"
  }
}

interface Pos {
  /** Session startedAt, epoch ms. */
  t: number
  i: string
  /** Read records with seq greater than this. */
  q: number
}

function encodeCursor(pos: Pos): string {
  return Buffer.from(JSON.stringify([1, pos.t, pos.i, pos.q]), "utf8").toString("base64url")
}

export function decodeConversationCursor(raw: string): Pos {
  try {
    const v = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown
    if (
      Array.isArray(v) &&
      v[0] === 1 &&
      typeof v[1] === "number" &&
      typeof v[2] === "string" &&
      typeof v[3] === "number" &&
      Number.isFinite(v[1]) &&
      Number.isFinite(v[3])
    ) {
      return { t: v[1], i: v[2], q: v[3] }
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
  /** Position to resume from once this item is consumed. */
  pos: Pos
}

interface PendingTurn {
  firstSeq: number
  firstTs: string
  text: string
  sealed: boolean
}

function tsInWindow(ts: string, sinceMs: number | undefined, untilMs: number | undefined): boolean {
  const t = Date.parse(ts)
  if (Number.isNaN(t)) return true
  if (sinceMs !== undefined && t < sinceMs) return false
  if (untilMs !== undefined && t > untilMs) return false
  return true
}

/** Stream one session's turns after `since` (a record seq). */
async function* sessionItems(
  source: ConversationSource,
  since: number,
  opts: ReadConversationOptions,
): AsyncGenerator<Item & { stop?: true }, void, undefined> {
  let records: AsyncGenerator<Record<string, unknown>, void, undefined>
  try {
    records = await openEventRecords(source.path, since)
  } catch {
    return
  }
  const t = startMs(source)
  const wantUser = !opts.roles || opts.roles.includes("user")
  const wantAssistant = !opts.roles || opts.roles.includes("assistant")
  const base = {
    sessionId: source.id,
    ...(source.label !== undefined ? { label: source.label } : {}),
    ...(source.harness !== undefined ? { harness: source.harness } : {}),
  }
  const mk = (
    seq: number,
    ts: string,
    role: ConversationRole,
    text: string,
    extra: { source?: string; open?: true },
  ): ConversationTurn => ({
    ...base,
    seq,
    ts,
    role,
    text,
    ...(extra.source !== undefined ? { source: extra.source } : {}),
    ...(extra.open ? { open: true as const } : {}),
    // Resume after this turn. Closed turns resume at their own seq; an open
    // turn resumes BEFORE its identity record (set by the caller).
    cursor: encodeCursor({ t, i: source.id, q: seq }),
  })

  let pending: PendingTurn | undefined
  let lastSeq = since
  let pastUntil = false

  const closeTurn = (endSeq: number): Item | undefined => {
    const p = pending
    pending = undefined
    if (!p) return undefined
    const text = p.text.trim()
    const pos: Pos = { t, i: source.id, q: endSeq }
    if (!text || !wantAssistant || !tsInWindow(p.firstTs, opts.sinceMs, opts.untilMs)) return { pos }
    const turn = mk(p.firstSeq, p.firstTs, "assistant", text, {})
    turn.cursor = encodeCursor(pos)
    return { turn, pos }
  }

  try {
    for await (const rec of records) {
      const seq = rec.seq as number
      const kind = typeof rec.kind === "string" ? rec.kind : ""
      const ts = typeof rec.ts === "string" ? rec.ts : ""
      if (kind === "user-prompt") {
        const closed = closeTurn(seq - 1)
        if (closed) yield closed
        lastSeq = seq
        const text = typeof rec.text === "string" ? rec.text : ""
        if (opts.untilMs !== undefined && ts && !tsInWindow(ts, undefined, opts.untilMs)) {
          pastUntil = true
          break
        }
        const pos: Pos = { t, i: source.id, q: seq }
        if (wantUser && text && tsInWindow(ts, opts.sinceMs, opts.untilMs)) {
          const turn = mk(seq, ts, "user", text, typeof rec.source === "string" ? { source: rec.source } : {})
          yield { turn, pos }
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
      if (kind === "turn-end") {
        const closed = closeTurn(seq)
        if (closed) yield closed
        lastSeq = seq
        continue
      }
      lastSeq = seq
    }
  } finally {
    await records.return(undefined)
  }
  if (pastUntil) return
  if (pending) {
    if (source.alive === true) {
      // Still running: return what there is, marked open, and stop the whole
      // read here. The cursor stays before the turn's identity record.
      const p = pending
      pending = undefined
      const pos: Pos = { t, i: source.id, q: p.firstSeq - 1 }
      const text = p.text.trim()
      if (text && wantAssistant && tsInWindow(p.firstTs, opts.sinceMs, opts.untilMs)) {
        const turn = mk(p.firstSeq, p.firstTs, "assistant", text, { open: true })
        turn.cursor = encodeCursor(pos)
        yield { turn, pos, stop: true }
      } else {
        yield { pos, stop: true }
      }
      return
    }
    const closed = closeTurn(lastSeq)
    if (closed) yield closed
  }
}

/**
 * One page of turns across `opts.sources`, in (session start, id, file) order.
 * Sources that cannot hold anything in the window are skipped without being
 * opened; files are streamed, never loaded whole.
 */
export async function readConversationPage(opts: ReadConversationOptions): Promise<ConversationPage> {
  const limit = Math.max(1, Math.min(Math.floor(opts.limit ?? CONVERSATION_DEFAULT_LIMIT), CONVERSATION_MAX_LIMIT))
  const from = opts.cursor ? decodeConversationCursor(opts.cursor) : undefined
  const turns: ConversationTurn[] = []
  let lastPos: Pos | undefined = from
  let hasMore = false
  const sources = [...opts.sources].sort(compareSources)

  outer: for (const source of sources) {
    const t = startMs(source)
    let since = 0
    if (from) {
      if (t < from.t || (t === from.t && source.id < from.i)) continue
      if (t === from.t && source.id === from.i) since = from.q
    }
    if (opts.untilMs !== undefined && t > opts.untilMs) continue
    let mtime: number
    try {
      mtime = (await stat(source.path)).mtimeMs
    } catch {
      continue
    }
    // A file last written before the window cannot hold anything in it,
    // unless the row is live (its writer may be about to append).
    if (opts.sinceMs !== undefined && mtime < opts.sinceMs && source.alive !== true) continue
    for await (const item of sessionItems(source, since, opts)) {
      if (item.turn) {
        if (turns.length >= limit) {
          hasMore = true
          break outer
        }
        turns.push(item.turn)
      }
      lastPos = item.pos
      if ((item as { stop?: true }).stop) break outer
    }
  }

  return {
    turns,
    hasMore,
    ...(lastPos ? { nextCursor: encodeCursor(lastPos) } : {}),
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

/**
 * Every row that may carry a label: the registry's (archived included) plus
 * the cold sessions only the on-disk sidecars still know. A registry row wins
 * over a sidecar of the same id.
 */
export function conversationRows(
  registry: Pick<SessionsRegistry, "list" | "transcriptBaseDir">,
): SessionDescriptor[] {
  const rows = new Map<string, SessionDescriptor>()
  for (const row of coldSessionRows(registry.transcriptBaseDir)) rows.set(row.id, row)
  for (const row of registry.list({ includeArchived: true, includeCold: true })) rows.set(row.id, row)
  return [...rows.values()]
}

/** Every session that carries `label` (exact match), live, ended or cold. */
export function sourcesForLabel(rows: readonly SourceRow[], label: string, baseDir?: string): ConversationSource[] {
  return rows.filter(r => r.label === label).map(r => toSource(r, baseDir))
}

/** A session and its restart lineage. */
export function sourcesForSession(rows: readonly SourceRow[], sessionId: string, baseDir?: string): ConversationSource[] {
  const byId = new Map(rows.map(r => [r.id, r]))
  return buildTranscriptChain(sessionId, id => byId.get(id) as never)
    .map(n => byId.get(n.sessionId))
    .filter((r): r is SourceRow => r !== undefined)
    .map(r => toSource(r, baseDir))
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
  if (age) return now - Number(age[1]) * AGE_UNIT_MS[age[2]!.toLowerCase()]!
  if (!/^\d{4}-\d{2}-\d{2}/.test(v)) return undefined
  const t = Date.parse(v)
  return Number.isNaN(t) ? undefined : t
}
