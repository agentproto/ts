/**
 * The only module that calls `mcp_imported_call`. The connection alias is
 * read from the app's settings at run time; nothing here names a server.
 */
import { APP_ID, BridgeError, callApp } from "./bridge.js"
import { safeHostUrl, safeHttpUrl } from "./url.js"

/** Every mailbox tool the screen may call. Pages extend this list. */
export const MAIL_TOOLS = ["mailbox_list", "mailbox_search", "mailbox_get_thread"] as const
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
