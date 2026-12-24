/**
 * Tolerant reader for `GET /approvals/inbox`: one list of what waits for a person, whatever its source (an
 * approval, a held harness permission, a question). It computes nothing: a missing fact stays missing, an entry
 * of a source this package does not know is kept as it is, and a malformed one never throws.
 */

import { readApproval } from "./read.js"
import type { ApprovalItem } from "./types.js"

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v)
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined)

/** One answer option of a held prompt, as the daemon showed it. `optionId` is what the answer is made with. */
export interface InboxOption {
  optionId: string
  name?: string
  kind?: string
}

/** What a held harness prompt or question shows. Questions and plans are kept as the daemon bounded and masked them. */
export interface InboxPrompt {
  toolName?: string
  title?: string
  text?: string
  options: InboxOption[]
  /** How many options are not in the list: the ones the daemon left out (too many, or an id too long to show whole) and the ones this reader could not read (no id). Absent when none. */
  moreOptions?: number
  question?: Record<string, unknown>
  planApproval?: Record<string, unknown>
  input?: unknown
}

/** Who decided, as the daemon proved it. `kind` is any text (`owner`, `delegate`, `unknown`, or one added later). */
export interface InboxDecidedBy {
  kind: string
  operator?: string
  channel?: string
}

/** One entry of the list. `source` is any string: a source added later is listed, never dropped. */
export interface InboxEntry {
  source: string
  id: string
  /** Why it is here, as the daemon said it. Absent reads `unknown`. */
  reason?: string
  state?: string
  openedAt?: string
  /** The route that answers it, as the daemon named it. The page never builds one. */
  answer?: { method: string; path: string }
  /** Who decided, when it was decided. Absent while it waits. */
  decidedBy?: InboxDecidedBy
  /** The held prompt an approval answers, when the daemon opened it for one. */
  answersPermission?: string
  sessionId?: string
  /** The request itself, for an approval. */
  approval?: ApprovalItem
  /** The held prompt, for a harness permission or a question. */
  prompt?: InboxPrompt
  /** True when the entry is listed but its content (`approval`, or the held prompt) could not be read: show it as unreadable, never as empty. Absent otherwise. */
  unreadableContent?: true
}

export interface InboxPage {
  items: InboxEntry[]
  /** What the history covers (`approvals-only`): shown, never guessed. */
  history?: string
  limit?: number
  nextCursor?: string
  /** True when the body was not a list at all: the page then says nothing, which is not "nothing waits". Absent when it was one. */
  malformed?: true
  /** How many entries could not be read and are not in `items`. Absent when none. */
  unreadable?: number
}

function readDecidedBy(v: unknown): InboxDecidedBy | undefined {
  if (!isRecord(v)) return undefined
  const kind = str(v.kind)
  if (kind === undefined || kind === "") return undefined
  const operator = str(v.operator)
  const channel = str(v.channel)
  return { kind, ...(operator !== undefined ? { operator } : {}), ...(channel !== undefined ? { channel } : {}) }
}

function readOptions(v: unknown): { options: InboxOption[]; dropped: number } {
  if (!Array.isArray(v)) return { options: [], dropped: 0 }
  const out: InboxOption[] = []
  let dropped = 0
  for (const o of v) {
    const optionId = isRecord(o) ? str(o.optionId) : undefined
    if (!isRecord(o) || optionId === undefined || optionId === "") {
      dropped++
      continue
    }
    const name = str(o.name)
    const kind = str(o.kind)
    out.push({ optionId, ...(name !== undefined ? { name } : {}), ...(kind !== undefined ? { kind } : {}) })
  }
  return { options: out, dropped }
}

function readPrompt(p: unknown): InboxPrompt | undefined {
  if (!isRecord(p)) return undefined
  const toolName = str(p.toolName)
  const title = str(p.title)
  const text = str(p.text)
  const { options, dropped } = readOptions(p.options)
  const more = (typeof p.moreOptions === "number" ? p.moreOptions : 0) + dropped
  return {
    ...(toolName !== undefined ? { toolName } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(text !== undefined ? { text } : {}),
    options,
    ...(more > 0 ? { moreOptions: more } : {}),
    ...(isRecord(p.question) ? { question: p.question } : {}),
    ...(isRecord(p.planApproval) ? { planApproval: p.planApproval } : {}),
    ...(p.input !== undefined ? { input: p.input } : {}),
  }
}

/** One entry of the list, or `undefined` when it has no id. */
export function readInboxEntry(raw: unknown): InboxEntry | undefined {
  if (!isRecord(raw)) return undefined
  const id = str(raw.id)
  const source = str(raw.source)
  if (id === undefined || id === "" || source === undefined || source === "") return undefined
  const reason = str(raw.reason)
  const state = str(raw.state)
  const openedAt = str(raw.openedAt)
  const decidedBy = readDecidedBy(raw.decidedBy)
  const answersPermission = str(raw.answersPermission)
  const sessionId = str(raw.sessionId)
  const answer = isRecord(raw.answer) && str(raw.answer.method) !== undefined && str(raw.answer.path) !== undefined ? { method: str(raw.answer.method)!, path: str(raw.answer.path)! } : undefined
  const approval = source === "approval" ? readApproval(raw.approval) : undefined
  // Only these two sources carry a held prompt; any other keeps its common fields and no prompt is made up for it.
  const holdsPrompt = source === "harness-permission" || source === "question"
  const prompt = holdsPrompt ? readPrompt(raw.permission) : undefined
  const unreadableContent = (source === "approval" && !approval) || (holdsPrompt && !prompt)
  return {
    source,
    id,
    ...(reason !== undefined ? { reason } : {}),
    ...(state !== undefined ? { state } : {}),
    ...(openedAt !== undefined ? { openedAt } : {}),
    ...(answer ? { answer } : {}),
    ...(decidedBy ? { decidedBy } : {}),
    ...(answersPermission !== undefined ? { answersPermission } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(approval ? { approval } : {}),
    ...(prompt ? { prompt } : {}),
    ...(unreadableContent ? { unreadableContent: true as const } : {}),
  }
}

/** The body of `GET /approvals/inbox`. A body that is not a list reads as `malformed`, never as an empty list; entries it cannot read are counted in `unreadable`. */
export function readInbox(body: unknown): InboxPage {
  if (!isRecord(body) || !Array.isArray(body.items)) return { items: [], malformed: true }
  const items: InboxEntry[] = []
  for (const raw of body.items) {
    const entry = readInboxEntry(raw)
    if (entry) items.push(entry)
  }
  const unreadable = body.items.length - items.length
  const history = str(body.history)
  const nextCursor = str(body.nextCursor)
  return {
    items,
    ...(history !== undefined ? { history } : {}),
    ...(typeof body.limit === "number" ? { limit: body.limit } : {}),
    ...(nextCursor !== undefined ? { nextCursor } : {}),
    ...(unreadable > 0 ? { unreadable } : {}),
  }
}

/** The approvals of a page, as the list component takes them. The held prompts are not approvals: they are read from `prompt`. An approval whose content could not be read is not here: it stays in `items`, flagged `unreadableContent`. */
export function approvalsOfInbox(page: InboxPage): ApprovalItem[] {
  return page.items.flatMap(e => (e.approval ? [e.approval] : []))
}

/**
 * What the page says when the daemon did not serve the list: a daemon too old to have it answers 404 (then the page falls
 * back to `GET /approvals` alone), a refusal answers 403.
 */
export function inboxUnavailable(status: number): "too-old" | "forbidden" | "error" {
  return status === 404 ? "too-old" : status === 403 ? "forbidden" : "error"
}
