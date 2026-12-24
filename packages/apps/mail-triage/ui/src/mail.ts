/**
 * The only module that calls `mcp_imported_call`. The connection alias is
 * read from the app's settings at run time; nothing here names a server.
 */
import { APP_ID, BridgeError, callApp } from "./bridge.js"
import { safeHostUrl, safeHttpUrl } from "./url.js"

/** Every mailbox tool the screen may call. Pages extend this list. */
export const MAIL_TOOLS = ["mailbox_list"] as const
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
  | { kind: "ready"; mailboxes: Mailbox[]; current: Mailbox; connectionsUrl?: string }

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
  return { kind: "ready", mailboxes, current, ...link }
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
