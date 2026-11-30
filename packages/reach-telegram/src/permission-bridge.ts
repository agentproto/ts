/**
 * Telegram front-end for the pending-permissions inbox.
 *
 * Every permission parked on one of the configured tools (default
 * `send_message`) is mirrored as a Telegram message with two tap buttons;
 * a tap from an allowed user in the configured chat resolves the pending
 * permission through `respondPermission` (`allow_once` / `reject_once`).
 *
 * The inbox stays the source of truth: the CLI / `permissions_respond` keep
 * working, and when the permission is resolved from there the buttons are
 * stripped. A Telegram outage never blocks anything beyond the permission's
 * own timeout, which fails closed.
 */

import { randomBytes } from "node:crypto"

import type {
  BridgePendingPermission,
  BridgePermissionEvent,
  BridgePermissionEvents,
  BridgePermissionRegistry,
  BridgeTelegramCredsStore,
} from "./host.js"

export const DEFAULT_BRIDGED_TOOLS: readonly string[] = ["send_message"]

const CALLBACK_PREFIX = "perm:"
// Telegram rejects text over 4096 characters. This cap is for the whole card and
// leaves room for the "... (truncated)" suffix and the outcome line added on close.
const MAX_BODY_CHARS = 3800

export interface PermissionTelegramBridgeOptions {
  events: BridgePermissionEvents
  registry: BridgePermissionRegistry
  telegramCreds: BridgeTelegramCredsStore
  /** Bot credential alias (`telegram_bot_token_set`). */
  alias: string
  /** Chat the approval messages go to, and the only chat taps are accepted from. */
  chatId: string
  /** Telegram user ids allowed to answer. Required and non-empty. */
  allowedUserIds: readonly string[]
  /** Tool names that get a Telegram approval. Default `["send_message"]`. */
  tools?: readonly string[]
  fetchImpl?: typeof fetch
  onError?: (err: unknown) => void
  /** Announce each parked permission by itself, from the session events
   *  (default true). The host sets false when REACH routes the ask: the router
   *  then calls `announce` and this bridge only renders and collects the tap. */
  announceOnRequested?: boolean
  /** Where a verified tap goes. The host points it at the inbound judge
   *  (`applyReachAnswer`); absent, the tap resolves the inbox directly. The
   *  bridge never decides on its own: it hands over who tapped and what. */
  answer?: (permissionId: string, input: PermissionTapAnswer) => Promise<{ ok: boolean }>
}

/** A verified tap, as handed to the host. */
export interface PermissionTapAnswer {
  /** The option the button stands for. */
  optionId: "allow_once" | "reject_once"
  decision: "approve" | "deny"
  actor: { kind: "telegram-callback"; id: string; verifiedBy: "chat+allowlist" }
}

export type PermissionTelegramAnnounceResult =
  | { posted: true }
  | { posted: false; reason: "already-posted" | "not-pending" }

export interface PermissionTelegramBridge {
  start(): void
  stop(): void
  /** Post one parked permission now. `content.text` is the host-built card
   *  text (REACH preview); without it the bridge renders its own. Does not
   *  filter by tool: choosing what to announce is the caller's. */
  announce(permissionId: string, content?: { text: string }): Promise<PermissionTelegramAnnounceResult>
  /** Feed a raw Telegram update. `handled: true` means it was a permission
   *  tap (answered or refused) and must not be processed any further. */
  handleUpdate(update: unknown): Promise<{ handled: boolean }>
}

interface Tracked {
  permissionId: string
  messageId: number
  text: string
}

interface CallbackQuery {
  id: string
  from?: { id?: number | string }
  message?: { message_id?: number; chat?: { id?: number | string } }
  data?: string
}

function describe(p: BridgePendingPermission): string {
  const raw = p.rawInput as { alias?: unknown; args?: unknown } | undefined
  const lines = [`Approval needed: ${p.toolName ?? "tool call"}`]
  if (raw && typeof raw === "object" && typeof raw.alias === "string") lines.push(`Server: ${raw.alias}`)
  lines.push(`Session: ${p.sessionId}`)
  const payload = raw && typeof raw === "object" && "args" in raw ? raw.args : p.rawInput
  if (payload !== undefined) {
    let body: string
    try {
      body = JSON.stringify(payload, null, 2) ?? String(payload)
    } catch {
      body = String(payload)
    }
    const room = Math.max(0, MAX_BODY_CHARS - lines.join("\n").length - 2)
    if (body.length > room) body = `${body.slice(0, room)}\n... (truncated)`
    lines.push("", body)
  } else {
    lines.push("", p.text)
  }
  return lines.join("\n")
}

export function createPermissionTelegramBridge(opts: PermissionTelegramBridgeOptions): PermissionTelegramBridge {
  if (opts.allowedUserIds.length === 0) {
    throw new Error("permission-telegram-bridge: allowedUserIds must list at least one Telegram user id")
  }
  const allowed = new Set(opts.allowedUserIds.map(String))
  const tools = new Set(opts.tools ?? DEFAULT_BRIDGED_TOOLS)
  const chatId = String(opts.chatId)
  const doFetch = opts.fetchImpl ?? fetch
  const reportError = opts.onError ?? (() => {})

  const byToken = new Map<string, Tracked>()
  const tokenByPermission = new Map<string, string>()
  let unsubscribe: (() => void) | undefined

  async function call(method: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const creds = await opts.telegramCreds.read(opts.alias)
    if (!creds) throw new Error(`permission-telegram-bridge: no Telegram bot token for alias "${opts.alias}"`)
    const res = await doFetch(`https://api.telegram.org/bot${creds.token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
    const json = (await res.json().catch(() => ({}))) as { ok?: boolean; description?: string; result?: Record<string, unknown> }
    if (!res.ok || json.ok !== true) {
      throw new Error(`telegram ${method} failed: ${json.description ?? res.status}`)
    }
    return json.result ?? {}
  }

  function forget(token: string): Tracked | undefined {
    const t = byToken.get(token)
    if (!t) return undefined
    byToken.delete(token)
    tokenByPermission.delete(t.permissionId)
    return t
  }

  async function closeMessage(t: Tracked, status: string): Promise<void> {
    await call("editMessageText", {
      chat_id: chatId,
      message_id: t.messageId,
      text: `${t.text}\n\n${status}`,
      reply_markup: { inline_keyboard: [] },
    })
  }

  async function announce(permissionId: string, content?: { text: string }): Promise<PermissionTelegramAnnounceResult> {
    if (tokenByPermission.has(permissionId)) return { posted: false, reason: "already-posted" }
    const p = opts.registry.listPendingPermissions().find(x => x.id === permissionId)
    if (!p) return { posted: false, reason: "not-pending" }
    const token = randomBytes(6).toString("hex")
    const text = content ? content.text.slice(0, MAX_BODY_CHARS) : describe(p)
    const result = await call("sendMessage", {
      chat_id: chatId,
      text,
      reply_markup: {
        inline_keyboard: [
          [
            { text: "Allow once", callback_data: `${CALLBACK_PREFIX}${token}:a` },
            { text: "Reject", callback_data: `${CALLBACK_PREFIX}${token}:r` },
          ],
        ],
      },
    })
    const messageId = Number(result.message_id)
    byToken.set(token, { permissionId, messageId, text })
    tokenByPermission.set(permissionId, token)
    return { posted: true }
  }

  async function onResolved(permissionId: string, decision: string): Promise<void> {
    const token = tokenByPermission.get(permissionId)
    if (!token) return
    const t = forget(token)
    if (!t) return
    await closeMessage(t, decision === "cancelled" ? "Expired or cancelled: nothing was sent." : `Resolved elsewhere: ${decision}.`)
  }

  async function answer(queryId: string, text: string): Promise<void> {
    try {
      await call("answerCallbackQuery", { callback_query_id: queryId, text })
    } catch (err) {
      reportError(err)
    }
  }

  return {
    start() {
      if (unsubscribe) return
      unsubscribe = opts.events.onAny(raw => {
        // The host delivers every session event; this adapter reads only the
        // permission ones, in the shapes `BridgePermissionEvent` mirrors.
        const ev = raw as BridgePermissionEvent
        if (ev.type === "session:permission-request") {
          if (opts.announceOnRequested === false) return
          // The tool filter belongs to the event path: an explicit `announce`
          // is the caller's choice.
          if (!ev.toolName || !tools.has(ev.toolName)) return
          announce(ev.permissionId).catch(reportError)
        } else if (ev.type === "session:permission-resolved") {
          onResolved(ev.permissionId, ev.decision).catch(reportError)
        }
      })
    },

    stop() {
      unsubscribe?.()
      unsubscribe = undefined
      byToken.clear()
      tokenByPermission.clear()
    },

    announce,

    async handleUpdate(update) {
      const cq = (update as { callback_query?: CallbackQuery } | null)?.callback_query
      if (!cq || typeof cq.data !== "string" || !cq.data.startsWith(CALLBACK_PREFIX)) return { handled: false }

      const fromId = cq.from?.id !== undefined ? String(cq.from.id) : ""
      const fromChat = cq.message?.chat?.id !== undefined ? String(cq.message.chat.id) : ""
      if (!allowed.has(fromId) || fromChat !== chatId) {
        await answer(cq.id, "Not authorised.")
        return { handled: true }
      }

      const [token, choice] = cq.data.slice(CALLBACK_PREFIX.length).split(":")
      const t = token ? forget(token) : undefined
      if (!t || (choice !== "a" && choice !== "r")) {
        await answer(cq.id, "Already handled or expired.")
        return { handled: true }
      }

      const approve = choice === "a"
      let result: { ok: boolean } | undefined
      try {
        const tap: PermissionTapAnswer = {
          optionId: approve ? "allow_once" : "reject_once",
          decision: approve ? "approve" : "deny",
          actor: { kind: "telegram-callback", id: fromId, verifiedBy: "chat+allowlist" },
        }
        result = opts.answer
          ? await opts.answer(t.permissionId, tap)
          : await opts.registry.respondPermission(t.permissionId, {
              decision: tap.decision,
              optionId: tap.optionId,
              scope: "once",
            })
      } catch (err) {
        reportError(err)
      }
      const ok = result?.ok === true
      // A refused answer (an option the driver did not offer) leaves the
      // permission parked: keep the card and its buttons so the human can
      // still answer, instead of claiming it is no longer pending.
      if (!ok && opts.registry.listPendingPermissions().some(x => x.id === t.permissionId)) {
        byToken.set(token!, t)
        tokenByPermission.set(t.permissionId, token!)
        await answer(cq.id, "Could not apply: still pending.")
        return { handled: true }
      }
      await answer(cq.id, ok ? (approve ? "Allowed" : "Rejected") : "Could not apply (already resolved?)")
      try {
        await closeMessage(
          t,
          ok ? (approve ? "Allowed once." : "Rejected: nothing was sent.") : "No longer pending.",
        )
      } catch (err) {
        reportError(err)
      }
      return { handled: true }
    },
  }
}
