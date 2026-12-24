/**
 * One read-only list of what waits for a person: the engine's approvals and the harness's held prompts and
 * questions. Each item keeps the route that already answers it; nothing here writes.
 */
import type { PendingPermission } from "../../sessions/types.js"
import { approvalViewOf, type ApprovalView } from "../classification.js"
import type { ApprovalListFilter } from "../filter.js"
import { isSensitiveKey, maskedPreview, REDACTED } from "../masked-preview.js"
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
  /** The decided requests only (every status but `pending`), newest opened first. Never with `status` or `state`; no held prompt or question is in it. */
  decided?: boolean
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

/** A held prompt's text is read to answer it: a wide bound, and a cut says so. */
export const INBOX_TEXT_MAX = 4_000
/** The most keys, choices or fields shown of one structure; the rest is counted, never listed. */
export const INBOX_WIDTH_MAX = 50
/** The longest identifier an answer is made with that is shown: a longer one is never shown cut, its entry is left out and counted. */
export const INBOX_ID_MAX = 200
const NESTED = "[nested]"

/** An identifier the answer is made with: given back as it is, never masked, and never cut: one longer than INBOX_ID_MAX is not shown. */
const idOf = (v: unknown): string | undefined => (typeof v === "string" && v.length <= INBOX_ID_MAX ? v : undefined)

/** A text as a person reads it: secret-shaped spans hidden, then cut when it is very long.
 *  The length announced after a cut is the length of the masked text, not of the original. */
const shownText = (value: string): string => {
  const masked = maskSecrets(value)
  return masked.length > INBOX_TEXT_MAX ? `${masked.slice(0, INBOX_TEXT_MAX)}... (${masked.length} chars)` : masked
}

/** A copy of any structure, bounded in depth and width: a value under a sensitive-looking key is hidden, a key and every text are masked. */
function maskedDeep(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return shownText(value)
  if (value === null || typeof value !== "object") return value
  if (depth > 8) return NESTED
  if (Array.isArray(value)) return value.slice(0, INBOX_WIDTH_MAX).map(v => maskedDeep(v, depth + 1))
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .slice(0, INBOX_WIDTH_MAX)
      .map(([k, v]) => [maskSecrets(k), isSensitiveKey(k) ? REDACTED : maskedDeep(v, depth + 1)]),
  )
}

const maskedInput = (raw: unknown): unknown => maskedDeep(maskedPreview(raw))

/** Only the parts of a question the protocol names are shown, each as a masked text; anything else a harness added is left out. */
function questionView(q: unknown): Record<string, unknown> {
  const text = (v: unknown): string | undefined => (typeof v === "string" ? shownText(v) : undefined)
  const id = idOf
  /** The kept entries of a list (those with a usable identifier under `key`, at most INBOX_WIDTH_MAX) and how many were left out. */
  const kept = (v: unknown, key: string): { items: Record<string, unknown>[]; more: Record<string, unknown> } => {
    const all = Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => typeof x === "object" && x !== null) : []
    const items = all.filter(x => id(x[key]) !== undefined).slice(0, INBOX_WIDTH_MAX)
    const left = (Array.isArray(v) ? v.length : 0) - items.length
    return { items, more: left > 0 ? { more: left } : {} }
  }
  const put = (k: string, v: unknown): Record<string, unknown> => (v === undefined ? {} : { [k]: v })
  const raw: Record<string, unknown> = typeof q === "object" && q !== null ? Object.fromEntries(Object.entries(q)) : {}
  const topChoices = kept(raw.choices, "optionId")
  const theFields = kept(raw.fields, "id")
  return {
    ...put("prompt", text(raw.prompt)),
    choices: topChoices.items.map(c => ({ ...put("optionId", id(c.optionId)), ...put("label", text(c.label)), ...put("description", text(c.description)) })),
    ...topChoices.more,
    allowFreeText: raw.allowFreeText === true,
    ...put("freeTextOptionId", id(raw.freeTextOptionId)),
    ...(Array.isArray(raw.fields)
      ? {
          fields: theFields.items.map(f => {
            const own = Array.isArray(f.choices) ? kept(f.choices, "value") : undefined
            return {
            ...put("id", id(f.id)),
            ...put("input", text(f.input)),
            ...put("header", text(f.header)),
            ...put("prompt", text(f.prompt)),
            ...(own
              ? { choices: own.items.map(c => ({ ...put("value", id(c.value)), ...put("label", text(c.label)), ...put("description", text(c.description)), ...put("preview", text(c.preview)) })), ...own.more }
              : {}),
            ...(typeof f.allowFreeText === "boolean" ? { allowFreeText: f.allowFreeText } : {}),
            ...(typeof f.required === "boolean" ? { required: f.required } : {}),
            ...put("recommended", own?.items.some(c => c.value === f.recommended) ? id(f.recommended) : text(f.recommended)),
            }
          }),
          ...(theFields.more.more !== undefined ? { moreFields: theFields.more.more } : {}),
        }
      : {}),
  }
}

/** Only the parts of a plan to approve the protocol names, as masked texts: the plan, where it is, the mode it leads to and the options that answer. */
function planApprovalView(plan: unknown): Record<string, unknown> {
  const raw: Record<string, unknown> = typeof plan === "object" && plan !== null ? Object.fromEntries(Object.entries(plan)) : {}
  const out: Record<string, unknown> = {}
  for (const key of ["plan", "planRef", "targetModeId", "approveOptionId", "rejectOptionId"]) {
    const v = raw[key]
    if (typeof v === "string") {
      const shown = key.endsWith("OptionId") ? idOf(v) : shownText(v)
      if (shown !== undefined) out[key] = shown
    }
  }
  return out
}

function permissionItem(p: PendingPermission): InboxItem {
  const isQuestion = p.request === "question" || p.question !== undefined
  const isPlan = !isQuestion && (p.request === "plan-approval" || p.planApproval !== undefined)
  // An option whose id is too long to be shown whole is left out and counted, never shown cut.
  const shownOptions = p.options.filter(o => idOf(o.optionId) !== undefined).slice(0, INBOX_WIDTH_MAX)
  return {
    source: isQuestion ? "question" : "harness-permission",
    id: p.id,
    sessionId: p.sessionId,
    reason: isQuestion ? "agent-question" : isPlan ? "plan-approval" : "harness-prompt",
    state: "pending",
    openedAt: p.requestedAt,
    answer: { method: "POST", path: `/permissions/${encodeURIComponent(p.id)}` },
    permission: {
      toolName: shownText(p.resolvedToolName ?? "unknown"),
      ...(p.toolName !== undefined ? { title: shownText(p.toolName) } : {}),
      text: shownText(p.text),
      options: shownOptions.map(o => ({ optionId: o.optionId, ...(o.name !== undefined ? { name: shownText(o.name) } : {}), ...(o.kind !== undefined ? { kind: shownText(o.kind) } : {}) })),
      ...(p.options.length > shownOptions.length ? { moreOptions: p.options.length - shownOptions.length } : {}),
      ...(p.rawInput !== undefined ? { input: maskedInput(p.rawInput) } : {}),
      ...(p.question !== undefined ? { question: questionView(p.question) } : {}),
      ...(p.planApproval !== undefined ? { planApproval: planApprovalView(p.planApproval) } : {}),
    },
  }
}

/** True when the query asks for what waits (the default): permissions and questions only ever wait. */
function wantsPending(f: ApprovalListFilter): boolean {
  return (f.status ?? "pending") === "pending" && (f.state ?? "pending") === "pending"
}

/** The filters that mean something for a held prompt. Any other filter present narrows to approvals, so a filter added later never lists prompts by mistake. */
const FILTERS_OF_A_HELD_PROMPT: ReadonlySet<string> = new Set(["status", "state", "sessionId"])
function filtersOnlyWhatPromptsHave(f: ApprovalListFilter): boolean {
  return Object.entries(f).every(([key, value]) => value === undefined || FILTERS_OF_A_HELD_PROMPT.has(key))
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
  const decided = query.decided === true
  const defaultView = !decided && query.filter.status === undefined && query.filter.state === undefined
  const filter: ApprovalListFilter = defaultView ? { ...query.filter, status: "pending" } : query.filter
  const pending = !decided && wantsPending(query.filter)
  const withPrompts = pending && filtersOnlyWhatPromptsHave(query.filter)
  // The held prompts first, then the approvals: a request answered between the two reads stays in what was read.
  const session = query.filter.sessionId
  const prompts = withPrompts ? sources.permissions(session !== undefined ? { sessionId: session } : undefined).filter(p => session === undefined || p.sessionId === session) : []
  const listed = list(Object.keys(filter).length > 0 ? filter : undefined)
  // Ordered by when a request was OPENED, not when it was decided: the page says so.
  const records = decided ? listed.filter(r => r.status !== "pending") : listed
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
