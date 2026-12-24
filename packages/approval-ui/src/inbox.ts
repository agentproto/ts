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
  /** How many options the daemon left out of the list (too many, or an id too long to show whole). */
  moreOptions?: number
  question?: Record<string, unknown>
  planApproval?: Record<string, unknown>
  input?: unknown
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
  /** Who decided, when it was decided: `owner`, `delegate` or `unknown`. */
  decidedBy?: string
  /** The held prompt an approval answers, when the daemon opened it for one. */
  answersPermission?: string
  sessionId?: string
  /** The request itself, for an approval. */
  approval?: ApprovalItem
  /** The held prompt, for a harness permission or a question. */
  prompt?: InboxPrompt
}

export interface InboxPage {
  items: InboxEntry[]
  /** What the history covers (`approvals-only`): shown, never guessed. */
  history?: string
  limit?: number
  nextCursor?: string
}

function readOptions(v: unknown): InboxOption[] {
  if (!Array.isArray(v)) return []
  const out: InboxOption[] = []
  for (const o of v) {
    if (!isRecord(o)) continue
    const optionId = str(o.optionId)
    if (optionId === undefined || optionId === "") continue
    const name = str(o.name)
    const kind = str(o.kind)
    out.push({ optionId, ...(name !== undefined ? { name } : {}), ...(kind !== undefined ? { kind } : {}) })
  }
  return out
}

function readPrompt(p: unknown): InboxPrompt | undefined {
  if (!isRecord(p)) return undefined
  const toolName = str(p.toolName)
  const title = str(p.title)
  const text = str(p.text)
  return {
    ...(toolName !== undefined ? { toolName } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(text !== undefined ? { text } : {}),
    options: readOptions(p.options),
    ...(typeof p.moreOptions === "number" ? { moreOptions: p.moreOptions } : {}),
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
  const decidedBy = str(raw.decidedBy)
  const answersPermission = str(raw.answersPermission)
  const sessionId = str(raw.sessionId)
  const answer = isRecord(raw.answer) && str(raw.answer.method) !== undefined && str(raw.answer.path) !== undefined ? { method: str(raw.answer.method)!, path: str(raw.answer.path)! } : undefined
  const approval = source === "approval" ? readApproval(raw.approval) : undefined
  const prompt = source === "approval" ? undefined : readPrompt(raw.permission)
  return {
    source,
    id,
    ...(reason !== undefined ? { reason } : {}),
    ...(state !== undefined ? { state } : {}),
    ...(openedAt !== undefined ? { openedAt } : {}),
    ...(answer ? { answer } : {}),
    ...(decidedBy !== undefined ? { decidedBy } : {}),
    ...(answersPermission !== undefined ? { answersPermission } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(approval ? { approval } : {}),
    ...(prompt ? { prompt } : {}),
  }
}

/** The body of `GET /approvals/inbox`. Anything that is not a list of entries reads as an empty page. */
export function readInbox(body: unknown): InboxPage {
  if (!isRecord(body)) return { items: [] }
  const items: InboxEntry[] = []
  for (const raw of Array.isArray(body.items) ? body.items : []) {
    const entry = readInboxEntry(raw)
    if (entry) items.push(entry)
  }
  const history = str(body.history)
  const nextCursor = str(body.nextCursor)
  return {
    items,
    ...(history !== undefined ? { history } : {}),
    ...(typeof body.limit === "number" ? { limit: body.limit } : {}),
    ...(nextCursor !== undefined ? { nextCursor } : {}),
  }
}

/** The approvals of a page, as the list component takes them. The held prompts are not approvals: they are read from `prompt`. */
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
