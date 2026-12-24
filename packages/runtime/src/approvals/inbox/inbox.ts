/**
 * One read-only list of what waits for a person: the engine's approvals and the harness's held prompts and
 * questions. Each item keeps the route that already answers it; nothing here writes.
 */
import type { PendingPermission } from "../../sessions/types.js"
import { approvalViewOf, type ApprovalView } from "../classification.js"
import type { ApprovalListFilter } from "../filter.js"
import { maskedPreview } from "../masked-preview.js"
import { maskSecrets } from "../mask-secrets.js"
import type { ApprovalRecord } from "../types.js"
import { decidedByOf, type DecidedBy } from "./decided-by.js"

export interface InboxSources {
  /** The held harness prompts and questions, read BEFORE the approvals so that nothing answered meanwhile hides what was waiting. */
  permissions(filter?: { sessionId?: string }): PendingPermission[]
  /** The approvals the daemon opened for a held prompt (the in-memory link). */
  linkedApprovalIds(subject: { kind: string; id: string }): readonly string[]
  isOwner?(channel: string, actorId: string | undefined): boolean
}

export interface InboxQuery {
  filter: ApprovalListFilter
  limit: number
  cursor?: string
}

export const INBOX_DEFAULT_LIMIT = 50
export const INBOX_MAX_LIMIT = 200

interface ItemBase {
  id: string
  /** Why it is here. */
  reason: string
  state: string
  openedAt: string
}

export type InboxItem =
  | (ItemBase & {
      source: "approval"
      answer?: { method: "POST"; path: string }
      decidedBy?: DecidedBy
      /** The held prompt this request answers, when the daemon opened it for one. */
      answersPermission?: string
      approval: ApprovalRecord & { view: ApprovalView }
    })
  | (ItemBase & {
      source: "harness-permission" | "question"
      sessionId: string
      answer: { method: "POST"; path: string }
      permission: Record<string, unknown>
    })

/** A copy of any value with every string passed through the secret masks (the card's own treatment of free text). */
function maskedDeep(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return maskSecrets(value)
  if (value === null || typeof value !== "object") return value
  if (depth > 8) return "[nested]"
  if (Array.isArray(value)) return value.map(v => maskedDeep(v, depth + 1))
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, maskedDeep(v, depth + 1)]))
}

const maskedInput = (raw: unknown): unknown => maskedDeep(maskedPreview(raw))

function permissionItem(p: PendingPermission): InboxItem {
  const isQuestion = p.request === "question" || p.question !== undefined
  return {
    source: isQuestion ? "question" : "harness-permission",
    id: p.id,
    sessionId: p.sessionId,
    reason: isQuestion ? "agent-question" : "harness-prompt",
    state: "pending",
    openedAt: p.requestedAt,
    answer: { method: "POST", path: `/permissions/${encodeURIComponent(p.id)}` },
    permission: {
      toolName: p.resolvedToolName ?? "unknown",
      ...(p.toolName !== undefined ? { title: maskSecrets(p.toolName) } : {}),
      text: maskSecrets(p.text),
      options: p.options.map(o => ({ optionId: o.optionId, ...(o.name !== undefined ? { name: maskSecrets(o.name) } : {}), ...(o.kind !== undefined ? { kind: o.kind } : {}) })),
      ...(p.rawInput !== undefined ? { input: maskedInput(p.rawInput) } : {}),
      ...(p.question !== undefined ? { question: maskedDeep(p.question) } : {}),
    },
  }
}

/** True when the query asks for what waits (the default): permissions and questions only ever wait. */
function wantsPending(f: ApprovalListFilter): boolean {
  return (f.status ?? "pending") === "pending" && (f.state ?? "pending") === "pending"
}

/** Only these filters mean something for a held prompt; any other one narrows to approvals. */
function filtersOnlyWhatPromptsHave(f: ApprovalListFilter): boolean {
  return f.sourceType === undefined && f.sourceId === undefined && f.sourceVerified === undefined && f.category === undefined && f.space === undefined && f.identity === undefined
}

const encodeCursor = (openedAt: string, id: string): string => Buffer.from(JSON.stringify([openedAt, id])).toString("base64url")
export function decodeInboxCursor(raw: string): [string, string] | undefined {
  try {
    const v: unknown = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"))
    return Array.isArray(v) && v.length === 2 && typeof v[0] === "string" && typeof v[1] === "string" ? [v[0], v[1]] : undefined
  } catch {
    return undefined
  }
}

export interface InboxPage {
  items: InboxItem[]
  /** Decided requests are kept for approvals only: held prompts and questions have no history. */
  history: "approvals-only"
  limit: number
  nextCursor?: string
}

export function buildInbox(sources: InboxSources, list: (filter?: ApprovalListFilter) => ApprovalRecord[], query: InboxQuery): InboxPage {
  const defaultView = query.filter.status === undefined && query.filter.state === undefined
  const filter: ApprovalListFilter = defaultView ? { ...query.filter, status: "pending" } : query.filter
  const pending = wantsPending(query.filter)
  const withPrompts = pending && filtersOnlyWhatPromptsHave(query.filter)
  // The held prompts first, then the approvals: a request answered between the two reads stays in what was read.
  const session = query.filter.sessionId
  const prompts = withPrompts ? sources.permissions(session !== undefined ? { sessionId: session } : undefined).filter(p => session === undefined || p.sessionId === session) : []
  const records = list(Object.keys(filter).length > 0 ? filter : undefined)
  const openIds = new Set(records.filter(r => r.status === "pending").map(r => r.id))

  const answers = new Map<string, string>()
  const shown: PendingPermission[] = []
  for (const p of prompts) {
    // Hidden only when the request that answers it is itself in this answer: with no proof of the link, both show.
    const linked = sources.linkedApprovalIds({ kind: "harness-permission", id: p.id }).find(a => openIds.has(a))
    if (linked === undefined) shown.push(p)
    else answers.set(linked, p.id)
  }

  const items: InboxItem[] = [
    ...records.map((record): InboxItem => {
      const view = approvalViewOf(record)
      const decidedBy = decidedByOf(record, sources.isOwner)
      const permission = answers.get(record.id)
      return {
        source: "approval",
        id: record.id,
        reason: view.reason,
        state: view.state,
        openedAt: record.requestedAt,
        ...(record.status === "pending" ? { answer: { method: "POST" as const, path: `/approvals/${encodeURIComponent(record.id)}/decision` } } : {}),
        ...(decidedBy ? { decidedBy } : {}),
        ...(permission !== undefined ? { answersPermission: permission } : {}),
        approval: { ...record, view },
      }
    }),
    ...shown.map(permissionItem),
  ]
  // What waits is read oldest first; a history, newest first.
  const dir = pending ? 1 : -1
  items.sort((a, b) => dir * (a.openedAt < b.openedAt ? -1 : a.openedAt > b.openedAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const after = query.cursor ? decodeInboxCursor(query.cursor) : undefined
  const rest = after
    ? items.filter(i => dir * (i.openedAt < after[0] ? -1 : i.openedAt > after[0] ? 1 : i.id < after[1] ? -1 : i.id > after[1] ? 1 : 0) > 0)
    : items
  const page = rest.slice(0, query.limit)
  const last = page[page.length - 1]
  return { items: page, history: "approvals-only", limit: query.limit, ...(rest.length > page.length && last ? { nextCursor: encodeCursor(last.openedAt, last.id) } : {}) }
}
