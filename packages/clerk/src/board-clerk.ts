/**
 * `board-clerk` - the BOARD arm of the clerk hook: the pass that turns an
 * agent's turn into board rows.
 *
 * ## WHAT IT DOES
 *
 * The clerk hook (AIP-68, `clerk-turn-end.ts`) runs ONE pass after a
 * session's turn ends. This module is the pass for a board: it reads the
 * session's last turns, extracts the three kinds of thing an agent states
 * out loud - a TASK (something to do), a PROMISE (something it committed
 * to) and a BLOCKER (something standing in the way) - and writes them to
 * the session's board, through a ledger the host injects
 * ({@link BoardClerkLedger}). This package imports nothing from the
 * runtime: the runtime's task ledger satisfies the interface structurally.
 *
 * ## WHY IT IS DETERMINISTIC
 *
 * The extraction is RULE-based, not LLM-based: a board is a place where
 * people look for the truth, and a pass that invents a task that was never
 * stated is worse than a pass that misses one. Every extracted item is a
 * sentence the agent actually wrote, quoted verbatim (trimmed), tagged with
 * its kind. The rules cover French and English phrasings; a sentence that
 * matches no rule is simply not an item.
 *
 * ## WHAT IT NEVER DOES
 *
 *   - it never runs unless the hook is enabled AND names the board arm:
 *     the hook is DISABLED by default and the default `run` names no arm;
 *   - it never writes to another session's board: the board is resolved by
 *     the ledger from the session itself, and the ledger re-checks reach;
 *   - it never writes the same item twice, even when a pass is replayed (a
 *     crash, a retry of the durable reaction): each pass diffs the items
 *     against the board's rows (closed ones included) AND gives each write
 *     a stable idempotency key, so the ledger refuses a duplicate on its own;
 *   - it never lets a failing ledger break the pass: a refused or thrown
 *     write is reported in the result and the other items still go through;
 *   - it never invents an owner, a due date or a priority.
 */

import { createHash } from "node:crypto"

import type {
  BoardItemKind,
  ClerkBoardRun,
  ClerkHookConfig,
} from "./clerk-hook-config.js"

/** One turn of the transcript the pass reads (the `{role, text}` shape
 *  the runtime's session evidence exposes). */
export interface BoardClerkTurn {
  role: "user" | "assistant"
  text: string
}

/** One item the pass extracted from a turn. */
export interface BoardItem {
  /** What kind of thing the agent stated. */
  kind: BoardItemKind
  /** The sentence the item came from, trimmed and tagged with its kind
   *  (`[task] …`, `[promise] …`, `[blocker] …`). */
  title: string
  /** The sentence the item came from, WITHOUT the kind tag. */
  source: string
}

/** How many items one pass writes at most when the config says nothing. */
export const BOARD_CLERK_DEFAULT_MAX_ITEMS = 10

/** How long a written row's title may be (the ledger has no limit; a
 *  board card does). */
export const BOARD_CLERK_MAX_TITLE_CHARS = 200

/** The prefix each kind gets on a board row. */
const KIND_TAG: Record<BoardItemKind, string> = {
  task: "[task]",
  promise: "[promise]",
  blocker: "[blocker]",
}

/**
 * Compile a phrase pattern with Unicode word limits. `\b` is ASCII-based: it
 * finds no limit between a space and "à", nor after "é", so a pattern that
 * starts or ends on an accented letter never matches with it. The
 * lookarounds below treat every letter and digit as a word character. `'`
 * in a source stands for either apostrophe (typed `'` or typographic `’`).
 */
function phrase(source: string): RegExp {
  return new RegExp(`(?<![\\p{L}\\p{N}_])(?:${source.replace(/'/g, "['\u2019]")})(?![\\p{L}\\p{N}_])`, "iu")
}

/** A BLOCKER wins over a PROMISE, and a PROMISE over a TASK: the most
 *  actionable reading of the sentence. French and English phrasings both count. */
const BLOCKER_PATTERNS: readonly RegExp[] = [
  "bloqu(?:ée?s?|age)",
  "blocked",
  "en attente de",
  "j'attends",
  "waiting (?:on|for)",
  "pas de r[ée]ponse",
  "needs? (?:approval|sign-?off|access|input|a decision)",
  "ne peux pas",
  "impossible de",
  "can't",
  "cannot",
  "d[ée]pend de",
].map(phrase)

const PROMISE_PATTERNS: readonly RegExp[] = [
  "je m'engage",
  "je promets",
  "je prends en charge",
  "je m'occupe de",
  "je garantis",
  "je vais",
  "je ferai",
  "i (?:will|promise|commit|shall)",
  "i'll",
  "i am going to",
].map(phrase)

const TASK_PATTERNS: readonly RegExp[] = [
  "todo",
  "t[âa]che",
  "action",
  "[àa] faire",
  "je dois",
  "il faut",
  "i need to",
  "i have to",
  "we need to",
  "next step",
  "next action",
  "prochaine [ée]tape",
  "prochain pas",
  "[àa] valider",
  "to (?:do|validate|review|prepare|send)",
].map(phrase)

/**
 * Split a turn's text into candidate sentences. Newlines and sentence
 * punctuation both break, and a leading list marker (`- `, `* `, `1. `)
 * is stripped - an agent's board items are usually bullets.
 */
export function splitBoardSentences(text: string): string[] {
  return text
    .split(/\n+|(?<=[.!?])\s+/u)
    .map(sentence => sentence.replace(/^\s*(?:[-*•‣]|\d+[.)])\s+/u, "").trim())
    .filter(sentence => sentence.length > 0)
}

/**
 * Classify one sentence: `blocker`, `promise`, `task`, or `undefined` when
 * the sentence states none of them.
 */
export function classifyBoardSentence(rawSentence: string): BoardItemKind | undefined {
  // A decomposed "à" (a + combining grave) must read like the composed one.
  const sentence = rawSentence.normalize("NFC")
  if (BLOCKER_PATTERNS.some(p => p.test(sentence))) return "blocker"
  if (PROMISE_PATTERNS.some(p => p.test(sentence))) return "promise"
  if (TASK_PATTERNS.some(p => p.test(sentence))) return "task"
  return undefined
}

/** The row title a classified sentence gets: the kind tag, then the
 *  sentence, whitespace-collapsed and capped. */
export function boardItemTitle(kind: BoardItemKind, source: string): string {
  const collapsed = source.replace(/\s+/g, " ").trim()
  const capped =
    collapsed.length > BOARD_CLERK_MAX_TITLE_CHARS
      ? `${collapsed.slice(0, BOARD_CLERK_MAX_TITLE_CHARS - 1)}…`
      : collapsed
  return `${KIND_TAG[kind]} ${capped}`
}

/**
 * Normalize a title for the duplicate check: case-folded, accent-free,
 * punctuation-free. Two rows whose normalized titles are equal (or where
 * one contains the other and the shorter is long enough to be meaningful)
 * are the same item.
 */
export function normalizeBoardTitle(title: string): string {
  return stripKindTag(title)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
}

/** The kind tag a board row carries (`[task] `, `[promise] `, `[blocker] `)
 *  - stripped before two titles are compared, so a row the pass wrote is
 *  recognized as the same item as the sentence it came from. */
export function stripKindTag(title: string): string {
  return title.replace(/^\s*\[(?:task|promise|blocker)\]\s*/i, "")
}

/** Below this length a containment is a coincidence, not a duplicate. */
const DUPLICATE_MIN_CONTAINMENT_CHARS = 24

/** Do two normalized titles describe the same item? */
export function isSameBoardItem(a: string, b: string): boolean {
  if (a === b) return true
  if (a.length < DUPLICATE_MIN_CONTAINMENT_CHARS) return false
  if (b.length < DUPLICATE_MIN_CONTAINMENT_CHARS) return false
  return a.includes(b) || b.includes(a)
}

/**
 * Extract the items a turn states. Only the ASSISTANT's own turns are
 * read: a board holds what the agent said, not what they were asked.
 */
export function extractBoardItems(
  turns: readonly BoardClerkTurn[],
  opts: { kinds?: readonly BoardItemKind[] } = {},
): BoardItem[] {
  // An explicit empty list writes nothing (a mistyped `kinds` must never widen the arm).
  const wanted = opts.kinds ? new Set(opts.kinds) : null
  const items: BoardItem[] = []
  const seen: string[] = []
  for (const turn of turns ?? []) {
    if (!turn || turn.role !== "assistant" || typeof turn.text !== "string") continue
    for (const sentence of splitBoardSentences(turn.text)) {
      const kind = classifyBoardSentence(sentence)
      if (!kind) continue
      if (wanted && !wanted.has(kind)) continue
      const source = sentence.replace(/\s+/g, " ").trim()
      const normalized = normalizeBoardTitle(source)
      if (seen.some(prev => isSameBoardItem(prev, normalized))) continue
      seen.push(normalized)
      items.push({ kind, title: boardItemTitle(kind, source), source })
    }
  }
  return items
}

/** What a ledger answers to a write. The runtime's `TaskWriteResult`
 *  satisfies it structurally. */
export interface BoardClerkWriteResult {
  ok: boolean
  error?: string
  /** Machine-readable refusal (e.g. `idempotency_key_closed`). */
  code?: string
  /** True when the ledger returned a row it already had for the key. */
  existing?: boolean
}

/** The slice of the task ledger the board pass writes through. */
export interface BoardClerkLedger {
  list(
    filter: { boardId?: string; includeClosed?: boolean } | undefined,
    caller: BoardClerkCaller,
  ): BoardClerkTask[]
  create(
    input: {
      title: string
      description?: string
      boardId?: string
      meta?: Record<string, string>
      /** Same key on the same board: the ledger returns the open row it has
       *  (`existing: true`) or refuses a closed one. */
      idempotencyKey?: string
    },
    caller: BoardClerkCaller,
  ): BoardClerkWriteResult
  resolveBoardId(caller: BoardClerkCaller, explicit?: string): string
}

/** Who the pass writes as: the agent's own session (so the rows are created
 *  by that session, on that session's board). */
export type BoardClerkCaller = { kind: "session"; sessionId: string }

/** The row shape the pass reads back (the ledger's own `TaskRecord`). */
export interface BoardClerkTask {
  taskId: string
  boardId: string
  title: string
  status: string
}

export interface BoardClerkPassInput {
  /** The session the pass runs for (the agent's session). */
  sessionId: string
  /** The session's last turns. */
  turns: readonly BoardClerkTurn[]
  /** The resolved hook config - the board arm's options come from it. */
  config: ClerkHookConfig
  /** The Task ledger. */
  ledger: BoardClerkLedger
}

export interface BoardClerkPassResult {
  /** The board the pass wrote to. */
  boardId: string
  /** How many rows were written. */
  created: number
  /** How many items were set aside: already on the board (closed rows
   *  included), refused or already answered by the ledger. */
  skipped: number
  /** How many items still to write were left for a later pass because the
   *  `maxItems` budget was spent. They keep their transcript order, so the
   *  next pass takes up where this one stopped. Not counted in `skipped`. */
  deferred: number
  /** The items this pass tried to write (at most `maxItems`). */
  items: BoardItem[]
  /** Errors the ledger returned (one per refused write). */
  errors: string[]
}

/** The board arm's options, or `undefined` when the config does not name
 *  the board arm. */
export function boardRunOf(config: ClerkHookConfig): ClerkBoardRun | undefined {
  return config.run?.board
}

/** The idempotency key of one item: per session, kind and normalized source
 *  text. A replay of the same pass gets the same key; another session, or
 *  another kind, gets another. */
export function boardItemKey(sessionId: string, item: BoardItem): string {
  const digest = createHash("sha1").update(normalizeBoardTitle(item.source)).digest("hex").slice(0, 16)
  return `clerk-board:${sessionId}:${item.kind}:${digest}`
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/**
 * Run the board pass: extract the items, set aside those already on the board,
 * and write what is missing, at most `maxItems` per pass.
 *
 * The budget applies to what is left to write, in transcript order: an item
 * already on the board never spends it, and what does not fit is reported as
 * `deferred` and picked up by the next pass (the same turns, replayed, make
 * progress instead of reconsidering the same first items).
 *
 * The pass never throws: a ledger that throws or refuses is reported in
 * `errors`, and the remaining items are still attempted. Running it twice on
 * the same turns writes nothing the second time.
 */
export function runBoardClerkPass(input: BoardClerkPassInput): BoardClerkPassResult {
  const caller: BoardClerkCaller = { kind: "session", sessionId: input.sessionId }
  const boardOptions = boardRunOf(input.config)
  const maxItems = boardOptions?.maxItems ?? BOARD_CLERK_DEFAULT_MAX_ITEMS
  const items = extractBoardItems(input.turns, {
    ...(boardOptions?.kinds ? { kinds: boardOptions.kinds } : {}),
  })
  const result: BoardClerkPassResult = { boardId: "", created: 0, skipped: 0, deferred: 0, items: [], errors: [] }

  let boardId: string
  try {
    boardId = input.ledger.resolveBoardId(caller, boardOptions?.boardId)
  } catch (err) {
    result.errors.push(`board: ${messageOf(err)}`)
    return result
  }
  result.boardId = boardId

  // A failed read only costs the diff: the idempotency key still stops a duplicate.
  const known: string[] = []
  try {
    for (const task of input.ledger.list({ boardId, includeClosed: true }, caller)) {
      known.push(normalizeBoardTitle(task.title))
    }
  } catch (err) {
    result.errors.push(`list: ${messageOf(err)}`)
  }

  const pending: BoardItem[] = []
  for (const item of items) {
    const normalized = normalizeBoardTitle(item.source)
    if (known.some(prev => isSameBoardItem(prev, normalized))) {
      result.skipped++
      continue
    }
    known.push(normalized)
    pending.push(item)
  }
  const batch = pending.slice(0, maxItems)
  result.deferred = pending.length - batch.length
  result.items = batch

  for (const item of batch) {
    let written: BoardClerkWriteResult
    try {
      written = input.ledger.create(
        {
          title: item.title,
          boardId,
          idempotencyKey: boardItemKey(input.sessionId, item),
          meta: { source: "clerk-board", kind: item.kind, sessionId: input.sessionId },
        },
        caller,
      )
    } catch (err) {
      result.skipped++
      result.errors.push(`create: ${messageOf(err)}`)
      continue
    }
    if (!written.ok) {
      result.skipped++
      // A closed row under the same key is the item already dealt with, not a failure.
      if (written.code !== "idempotency_key_closed") result.errors.push(written.error ?? "write refused")
      continue
    }
    if (written.existing) result.skipped++
    else result.created++
  }

  return result
}
