/**
 * The only module that calls `mcp_imported_call`. The connection alias is
 * read from the app's settings at run time; nothing here names a server.
 */
import { APP_ID, BridgeError, callApp } from "./bridge.js"
import { runSessionId } from "./automation.js"
import { safeHostUrl, safeHttpUrl } from "./url.js"

/** Every mailbox tool the screen may call. Pages extend this list. */
export const MAIL_TOOLS = ["mailbox_list", "mailbox_search", "mailbox_get_thread", "mailbox_triage_plan", "mailbox_triage_apply"] as const
export type MailTool = (typeof MAIL_TOOLS)[number]

export interface Rights {
  read: boolean
  triage: boolean
  compose: boolean
  send: boolean
}

export interface Mailbox {
  id: string
  address?: string
  driver?: string
  webUrl?: string
  rights: Rights
}

export type MailboxState =
  | { kind: "no-mailbox"; connectionsUrl?: string }
  | { kind: "unreachable" }
  | { kind: "ready"; connection: string; mailboxes: Mailbox[]; current: Mailbox; connectionsUrl?: string }

interface Settings {
  connection: string | null
  mailbox: string | null
  connectionsUrl?: string
}

export async function readSettings(): Promise<Settings> {
  const res = (await callApp("app_data_read", { appId: APP_ID, path: "settings.json" })) as {
    content?: { connection?: unknown; mailbox?: unknown; connections_url?: unknown }
  }
  const c = res?.content ?? {}
  return {
    connection: typeof c.connection === "string" && c.connection !== "" ? c.connection : null,
    mailbox: typeof c.mailbox === "string" && c.mailbox !== "" ? c.mailbox : null,
    ...(safeHostUrl(c.connections_url) ? { connectionsUrl: safeHostUrl(c.connections_url)! } : {}),
  }
}

export async function callMail(alias: string, toolName: string, args: Record<string, unknown> = {}): Promise<unknown> {
  if (!(MAIL_TOOLS as readonly string[]).includes(toolName)) {
    throw new BridgeError(`mailbox tool "${toolName}" is not in the closed list`)
  }
  return callApp("mcp_imported_call", { alias, toolName, args })
}

function bool(value: unknown): boolean {
  return value === true
}

export function parseMailboxes(raw: unknown): Mailbox[] {
  const list = (raw as { mailboxes?: unknown })?.mailboxes
  if (!Array.isArray(list)) return []
  return list.flatMap(item => {
    const m = item as Record<string, unknown>
    if (typeof m?.id !== "string") return []
    const cap = (m.capabilities ?? {}) as Record<string, unknown>
    return [
      {
        id: m.id,
        ...(typeof m.address === "string" ? { address: m.address } : {}),
        ...(typeof m.driver === "string" ? { driver: m.driver } : {}),
        ...(typeof m.webUrl === "string" ? { webUrl: m.webUrl } : {}),
        rights: { read: bool(cap.read), triage: bool(cap.triage), compose: bool(cap.compose), send: bool(cap.send) },
      },
    ]
  })
}

/**
 * The mailbox this installation points at. A settings failure is a bridge
 * error (the caller shows "Not measured"); a mailbox that does not answer is
 * an `unreachable` state.
 */
export async function loadMailboxes(preferred?: string): Promise<MailboxState> {
  const settings = await readSettings()
  const link = settings.connectionsUrl ? { connectionsUrl: settings.connectionsUrl } : {}
  if (!settings.connection) return { kind: "no-mailbox", ...link }
  let mailboxes: Mailbox[]
  try {
    mailboxes = parseMailboxes(await callMail(settings.connection, "mailbox_list"))
  } catch {
    return { kind: "unreachable" }
  }
  if (mailboxes.length === 0) return { kind: "no-mailbox", ...link }
  const wanted = preferred ?? settings.mailbox
  const current = mailboxes.find(m => m.id === wanted) ?? mailboxes[0]!
  return { kind: "ready", connection: settings.connection, mailboxes, current, ...link }
}

/** Link to the mailbox's own web page, on the right account. */
export function mailboxLink(mailbox: Mailbox): string | undefined {
  if (mailbox.webUrl) return safeHttpUrl(mailbox.webUrl)
  if (mailbox.address && /gmail|google/i.test(mailbox.driver ?? "")) {
    return `https://mail.google.com/mail/?authuser=${encodeURIComponent(mailbox.address)}`
  }
  return undefined
}

/** A connection the host has imported; only its alias is used. */
export async function listConnections(): Promise<string[]> {
  const res = (await callApp("mcp_imported_list", {})) as { imports?: Array<{ alias?: unknown }> }
  const list = Array.isArray(res?.imports) ? res.imports : []
  return list.flatMap(i => (typeof i?.alias === "string" && i.alias !== "" ? [i.alias] : []))
}

/** Writes some settings through the app's own tool. */
export async function saveSettings(patch: { connection?: string | null; mailbox?: string | null }): Promise<void> {
  await callApp("mailtriage.settings.set", { patch })
}

export type MailboxesOf =
  | { kind: "no-connection" }
  | { kind: "none" }
  | { kind: "unreachable" }
  | { kind: "ready"; mailboxes: Mailbox[]; current: Mailbox | undefined }

export interface SettingsModel {
  connections: string[]
  connection: string | null
  mailbox: string | null
  connectionsUrl?: string
  mailboxes: MailboxesOf
}

/** Everything the Settings page shows. A bridge failure rejects. */
export async function loadSettingsModel(): Promise<SettingsModel> {
  const [settings, connections] = await Promise.all([readSettings(), listConnections()])
  const base = { connections, connection: settings.connection, mailbox: settings.mailbox, ...(settings.connectionsUrl ? { connectionsUrl: settings.connectionsUrl } : {}) }
  if (!settings.connection) return { ...base, mailboxes: { kind: "no-connection" } }
  let mailboxes: Mailbox[]
  try {
    mailboxes = parseMailboxes(await callMail(settings.connection, "mailbox_list"))
  } catch {
    return { ...base, mailboxes: { kind: "unreachable" } }
  }
  if (mailboxes.length === 0) return { ...base, mailboxes: { kind: "none" } }
  return { ...base, mailboxes: { kind: "ready", mailboxes, current: mailboxes.find(m => m.id === settings.mailbox) ?? mailboxes[0] } }
}

/* ------------------------------------------------------------ waiting list */

export interface WaitingItem {
  id: string | null
  /** The conversation id; without it the row has no link to a thread. */
  threadId: string | null
  from: string
  subject: string
  reason: string
  receivedAt?: string
}

export interface WaitingList {
  updatedAt?: string
  items: WaitingItem[]
}

const text = (v: unknown): string => (typeof v === "string" ? v : "")

/** The list the latest recorded pass left, or null when no pass was recorded. */
export async function loadWaiting(): Promise<WaitingList | null> {
  const res = (await callApp("app_data_read", { appId: APP_ID, path: "waiting.json" })) as { exists?: boolean; content?: unknown }
  const c = res?.content as { updated_at?: unknown; items?: unknown } | undefined
  if (res?.exists === false || !c || typeof c !== "object") return null
  const items = Array.isArray(c.items) ? c.items : []
  return {
    ...(typeof c.updated_at === "string" ? { updatedAt: c.updated_at } : {}),
    items: items.flatMap(raw => {
      const w = raw as Record<string, unknown>
      if (!w || typeof w !== "object") return []
      return [
        {
          id: typeof w.id === "string" && w.id !== "" ? w.id : null,
          threadId: typeof w.thread_id === "string" && w.thread_id !== "" ? w.thread_id : null,
          from: text(w.from),
          subject: text(w.subject),
          reason: text(w.reason),
          ...(typeof w.received_at === "string" && !Number.isNaN(Date.parse(w.received_at)) ? { receivedAt: w.received_at } : {}),
        },
      ]
    }),
  }
}

/* ------------------------------------------------------------------ rules */

export interface RuleFamily {
  id: string
  name: string
  enabled: boolean
  action: string
  labelName: string | null
  query: string | null
  cap: number
}

export interface RulesView {
  guard: string
  neverFile: string[]
  families: RuleFamily[]
}

/** Exactly what `mailtriage.rules.get` returned: same order, nothing recomposed. */
export async function loadRules(): Promise<RulesView> {
  const raw = (await callApp("mailtriage.rules.get")) as Record<string, unknown>
  if (!raw || typeof raw.guard !== "string" || !Array.isArray(raw.families)) throw new BridgeError("unexpected rules answer")
  return {
    guard: raw.guard,
    neverFile: Array.isArray(raw.never_file) ? raw.never_file.filter((v): v is string => typeof v === "string") : [],
    families: raw.families.map(item => {
      const f = item as Record<string, unknown>
      return {
        id: text(f.id),
        name: text(f.name) || text(f.id),
        enabled: f.enabled !== false,
        action: text(f.action),
        labelName: typeof f.label_name === "string" ? f.label_name : null,
        query: typeof f.query === "string" ? f.query : null,
        cap: typeof f.cap === "number" ? f.cap : 0,
      }
    }),
  }
}

/* ----------------------------------------------------------- thread, search */

export interface ThreadMessage {
  id: string
  from: string
  to: string
  subject: string
  body: string
  at: string
}

export interface ThreadView {
  id: string
  messages: ThreadMessage[]
  /** The connector's own web address for the thread; never guessed. */
  webUrl?: string
}

export async function loadThread(state: { connection: string; current: Mailbox }, threadId: string): Promise<ThreadView> {
  const raw = (await callMail(state.connection, "mailbox_get_thread", { mailbox: state.current.id, thread_id: threadId })) as {
    thread?: { id?: unknown; webUrl?: unknown; messages?: unknown }
  }
  const th = raw?.thread
  if (!th || !Array.isArray(th.messages)) throw new BridgeError("unexpected thread answer")
  const webUrl = safeHttpUrl(th.webUrl)
  return {
    id: typeof th.id === "string" ? th.id : threadId,
    messages: th.messages.map(item => {
      const m = item as Record<string, unknown>
      return { id: text(m.id), from: text(m.from), to: text(m.to), subject: text(m.subject), body: text(m.text) || text(m.snippet), at: text(m.timestamp) }
    }),
    ...(webUrl ? { webUrl } : {}),
  }
}

/** Link to open a thread on the mailbox's own web page: the thread's address, else the chosen mailbox's. */
export function threadLink(thread: ThreadView, mailbox: Mailbox): string | undefined {
  return thread.webUrl ?? safeHttpUrl(mailbox.webUrl)
}

export interface SearchHit {
  id: string
  threadId: string
  from: string
  subject: string
  snippet: string
  at: string
}

export interface SearchResult {
  hits: SearchHit[]
  more: boolean
}

export async function searchMail(state: { connection: string; current: Mailbox }, query: string): Promise<SearchResult> {
  const raw = (await callMail(state.connection, "mailbox_search", { mailbox: state.current.id, query, limit: 20 })) as {
    items?: unknown
    truncated?: unknown
  }
  const items = Array.isArray(raw?.items) ? raw.items : []
  return {
    hits: items.flatMap(item => {
      const m = item as Record<string, unknown>
      if (!m || typeof m.id !== "string") return []
      return [{ id: m.id, threadId: text(m.threadId) || m.id, from: text(m.from), subject: text(m.subject), snippet: text(m.snippet), at: text(m.timestamp) }]
    }),
    more: raw?.truncated === true,
  }
}

/* ------------------------------------------------------------ history */

const count = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null)
const nonEmpty = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null)
const rec = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {})

export const COUNTER_KEYS = ["filed", "marked_read", "trashed", "drafts_created", "replies_sent"] as const
export type CounterKey = (typeof COUNTER_KEYS)[number]
export type Counters = Record<CounterKey, number | null>
export type RunStatus = "started" | "succeeded" | "failed" | "undone"

export interface FamilyLine {
  id: string
  filed: number | null
  remaining: number | null
  held_by_guard: number | null
  truncated: boolean | null
}

export interface RunRow {
  id: string
  started_at: string
  finished_at: string | null
  status: RunStatus
  reached_mailbox: boolean | null
  truncated: boolean | null
  undone_at: string | null
  /** Null when the index line predates the per family counts. */
  by_family: FamilyLine[] | null
}

export interface Health {
  last_success: string | null
  without_report: string[]
  last_truncated: string | null
  no_report_for_over_a_day: boolean
}

export interface RunList {
  runs: RunRow[]
  totals: { day: Counters; week: Counters; month: Counters }
  health: Health
}

const STATUSES: RunStatus[] = ["started", "succeeded", "failed", "undone"]

function parseCounters(raw: unknown): Counters {
  const c = rec(raw)
  return Object.fromEntries(COUNTER_KEYS.map(k => [k, count(c[k])])) as Counters
}

function parseFamilyLine(raw: unknown): FamilyLine[] {
  const f = rec(raw)
  return typeof f.id === "string"
    ? [{ id: f.id, filed: count(f.filed), remaining: count(f.remaining), held_by_guard: count(f.held_by_guard), truncated: typeof f.truncated === "boolean" ? f.truncated : null }]
    : []
}

/** The list exactly as `mailtriage.run.list` renders it; a missing value stays null. */
export function parseRunList(raw: unknown): RunList {
  const r = rec(raw)
  const totals = rec(r.totals)
  const h = rec(r.health)
  const runs = (Array.isArray(r.runs) ? r.runs : []).flatMap((item): RunRow[] => {
    const e = rec(item)
    const id = nonEmpty(e.id)
    const started = nonEmpty(e.started_at)
    if (!id || !started) return []
    const status = STATUSES.includes(e.status as RunStatus) ? (e.status as RunStatus) : "failed"
    return [
      {
        id,
        started_at: started,
        finished_at: nonEmpty(e.finished_at),
        status,
        reached_mailbox: typeof e.reached_mailbox === "boolean" ? e.reached_mailbox : null,
        truncated: typeof e.truncated === "boolean" ? e.truncated : null,
        undone_at: nonEmpty(e.undone_at),
        by_family: Array.isArray(e.by_family) ? e.by_family.flatMap(parseFamilyLine) : null,
      },
    ]
  })
  return {
    runs,
    totals: { day: parseCounters(totals.day), week: parseCounters(totals.week), month: parseCounters(totals.month) },
    health: {
      last_success: nonEmpty(h.last_success),
      without_report: Array.isArray(h.without_report) ? h.without_report.filter((x): x is string => typeof x === "string") : [],
      last_truncated: nonEmpty(h.last_truncated),
      no_report_for_over_a_day: h.no_report_for_over_a_day === true,
    },
  }
}

export async function loadHistory(): Promise<RunList> {
  return parseRunList(await callApp("mailtriage.run.list", { limit: 50 }))
}

/* ---------------------------------------------------------- one pass */

export interface FiledMail {
  id: string
  from: string
  subject: string
}

export interface RunFamily extends FamilyLine {
  action: string
  filed_mails: FiledMail[]
}

export interface UndoTarget {
  connection: string | null
  mailbox: string | null
  families: Array<{ id: string; action: string; label_name: string | null }>
}

export interface RunDetail {
  id: string
  started_at: string
  finished_at: string | null
  status: RunStatus
  run_ref: string | null
  undone_at: string | null
  /** Where the pass acted, as recorded with its report; null for a pass recorded before this existed. */
  undo_target: UndoTarget | null
  families: RunFamily[]
  errors: string[]
}

function parseUndoTarget(raw: unknown): UndoTarget | null {
  const t = rec(raw)
  if (!Array.isArray(t.families)) return null
  return {
    connection: nonEmpty(t.connection),
    mailbox: nonEmpty(t.mailbox),
    families: t.families.flatMap(f => {
      const x = rec(f)
      return typeof x.id === "string" && typeof x.action === "string" ? [{ id: x.id, action: x.action, label_name: nonEmpty(x.label_name) }] : []
    }),
  }
}

const SAFE_RUN_ID = /^[A-Za-z0-9_-]+$/

/** The full report of one pass, or null when there is no such pass. */
export async function loadRun(id: string): Promise<RunDetail | null> {
  if (!SAFE_RUN_ID.test(id)) return null
  const res = rec(await callApp("app_data_read", { appId: APP_ID, path: `runs/${id}.json` }))
  const c = rec(res.content)
  const started = nonEmpty(c.started_at)
  if (c.id !== id || !started) return null
  return {
    id,
    started_at: started,
    finished_at: nonEmpty(c.finished_at),
    status: STATUSES.includes(c.status as RunStatus) ? (c.status as RunStatus) : "failed",
    run_ref: nonEmpty(c.run_ref),
    undone_at: nonEmpty(c.undone_at),
    undo_target: parseUndoTarget(c.undo_target),
    families: (Array.isArray(c.families) ? c.families : []).flatMap((item): RunFamily[] => {
      const f = rec(item)
      const [line] = parseFamilyLine(f)
      if (!line) return []
      const mails = (Array.isArray(f.filed_mails) ? f.filed_mails : []).flatMap((m): FiledMail[] => {
        const x = rec(m)
        return typeof x.id === "string" ? [{ id: x.id, from: typeof x.from === "string" ? x.from : "", subject: typeof x.subject === "string" ? x.subject : "" }] : []
      })
      return [{ ...line, action: typeof f.action === "string" ? f.action : "label", filed_mails: mails }]
    }),
    errors: (Array.isArray(c.errors) ? c.errors : []).flatMap(e => (nonEmpty(rec(e).message) ? [nonEmpty(rec(e).message)!] : [])),
  }
}

const SESSION_WINDOW_MS = 10 * 60_000

/**
 * The id of the session that ran a pass: from the pass's own `run_ref`, else
 * the execution started closest to the pass's start time (within ten
 * minutes). Undefined when nothing matches or a call fails. The host bridge
 * offers no way to open a session, so the screen only shows the id.
 */
export async function findSession(run: Pick<RunDetail, "started_at" | "run_ref">): Promise<string | undefined> {
  try {
    let runId = run.run_ref ?? undefined
    if (!runId) {
      const listed = (await callApp("workflow_list", {})) as unknown
      const rows = Array.isArray(listed) ? listed : Array.isArray(rec(listed).items) ? (rec(listed).items as unknown[]) : []
      const target = Date.parse(run.started_at)
      let best = SESSION_WINDOW_MS + 1
      for (const row of rows) {
        const r = rec(row)
        const gap = Math.abs(new Date(r.startedAt as string | number).getTime() - target)
        if (typeof r.runId === "string" && gap < best) {
          best = gap
          runId = r.runId
        }
      }
    }
    if (!runId) return undefined
    return runSessionId(await callApp("workflow_status", { runId }))
  } catch {
    // A `run_ref` may name a session rather than a workflow run: show it as it is.
    return run.run_ref ?? undefined
  }
}

/* -------------------------------------------------------------- undo */

interface UndoStep {
  family: string
  ids: string[]
  action: Record<string, unknown>
}

/** What puts a family's mails back, from the action the pass applied. */
function reverseAction(action: string, label: string | null): Record<string, unknown> | undefined {
  if (action === "mark_read") return { type: "markUnread" }
  if (action === "trash") return { type: "label", addLabelIds: ["INBOX"], removeLabelIds: ["TRASH"] }
  if (action === "label" && label) return { type: "label", addLabelIds: ["INBOX"], removeLabelIds: [label] }
  return undefined
}

/**
 * Puts back exactly the mails a pass filed, on the connection, mailbox and labels recorded with it, then notes it in the app data.
 * Every plan is built first (nothing changes in the mailbox) and must cover
 * exactly the pass's mail identifiers; only then are the plans applied.
 * Resolves to the number of mails put back.
 */
export async function undoRun(run: RunDetail, mailbox: Mailbox): Promise<number> {
  const target = run.undo_target
  if (!target?.connection) throw new BridgeError("this pass has no recorded target")
  const connection = target.connection
  // The mailbox the pass named; a pass that named none used the screen's mailbox.
  const mailboxId = target.mailbox ?? mailbox.id
  const steps: UndoStep[] = []
  for (const f of run.families) {
    if (f.filed_mails.length === 0) continue
    const action = reverseAction(f.action, target.families.find(x => x.id === f.id)?.label_name ?? null)
    if (!action) throw new BridgeError(`family "${f.id}" cannot be put back`)
    steps.push({ family: f.id, ids: f.filed_mails.map(m => m.id), action })
  }
  if (steps.length === 0) throw new BridgeError("nothing to undo")
  const plans: Array<{ step: UndoStep; planId: string }> = []
  for (const step of steps) {
    const plan = rec(await callMail(connection, "mailbox_triage_plan", { mailbox: mailboxId, criteria: { messageIds: step.ids }, action: step.action }))
    if (typeof plan.plan_id !== "string" || plan.count !== step.ids.length) throw new BridgeError(`the plan for "${step.family}" does not match the pass`)
    plans.push({ step, planId: plan.plan_id })
  }
  const restored: Array<{ id: string; restored: number | null }> = []
  for (const { step, planId } of plans) {
    const done = rec(await callMail(connection, "mailbox_triage_apply", { plan_id: planId, confirm: true }))
    restored.push({ id: step.family, restored: count(done.modified_count) })
  }
  await callApp("mailtriage.run.undo.record", { run_id: run.id, families: restored })
  return restored.reduce((sum, f) => sum + (f.restored ?? 0), 0)
}
