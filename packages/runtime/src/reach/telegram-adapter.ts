/**
 * The `telegram` adapter kind: the Telegram approval bridge
 * (`@agentproto/reach-telegram`), wrapped where it is. It is the floor: no
 * dependency outside the adapter package, it talks only to `api.telegram.org`.
 *
 * It answers for an approval `ask` only (`ask.ref` is the approval id). The
 * card text, the buttons and the close on decided or expired stay the
 * bridge's own; this adapter's `close` only retires a presentation that a
 * reminder replaced (`superseded`).
 */

import type { ReachAdapter, ReachCapabilities, ReachMessage, ReachReceipt, ReachReceiptBody } from "@agentproto/reach"
import type { ApprovalTelegramBridge, PermissionTelegramBridge } from "@agentproto/reach-telegram"

import { permissionDedupeKey, REMINDER_SECTION_TITLE } from "./message.js"

export const TELEGRAM_REACH_CAPABILITIES: ReachCapabilities = {
  maxChars: 4096,
  actions: 2,
  files: true,
  link: true,
  defers: false,
  retracts: true,
  identity: true,
}

/** What the adapter needs of the bridge. `tell` is optional so a bridge that
 *  only announces approvals still fits: a tell then answers `undelivered`. */
export type TelegramReachBridge = Pick<ApprovalTelegramBridge, "announce"> & Partial<Pick<ApprovalTelegramBridge, "tell" | "supersede">>

/** The reminder text of a re-presentation, from its `Reminder` section. */
function reminderPreface(message: ReachMessage): string | undefined {
  return message.sections?.find(s => s.title === REMINDER_SECTION_TITLE)?.text
}

/** The plain text of a tell: the summary, then each link on its own line. */
function tellText(message: ReachMessage): string {
  const lines = [message.summary]
  for (const link of message.links ?? []) lines.push(link.label === link.url ? link.url : `${link.label}: ${link.url}`)
  return lines.join("\n")
}

/** What the adapter needs of the permission bridge: post a parked permission
 *  with the host-built text. */
export type TelegramPermissionReachBridge = Pick<PermissionTelegramBridge, "announce">

/** The card text of a permission ask: the summary, then each section. */
function askText(message: ReachMessage): string {
  const lines = [message.summary]
  for (const section of message.sections ?? []) lines.push("", `${section.title}: ${section.text}`)
  return lines.join("\n")
}

export interface TelegramReachAdapterOptions {
  id: string
  /** The route entry's alias. Absent: the bridge's own. */
  alias?: string
  /** Absent (or resolving to undefined) when the daemon has no Telegram
   *  approval cards configured. A function is read at send time, so the route
   *  can be built before the bridge. */
  bridge?: TelegramReachBridge | (() => TelegramReachBridge | undefined)
  /** The permission bridge, when the daemon has one: serves a `permission:`
   *  ask the same way the approval bridge serves an approval one. */
  permissionBridge?: TelegramPermissionReachBridge | (() => TelegramPermissionReachBridge | undefined)
  /** The alias the bridge was built with. */
  bridgeAlias?: string
  onError?: (err: unknown) => void
  now?: () => Date
}

export function createTelegramReachAdapter(opts: TelegramReachAdapterOptions): ReachAdapter {
  const now = opts.now ?? (() => new Date())
  const receipt = (body: ReachReceiptBody): ReachReceipt =>
    ({ ...body, adapterId: opts.id, at: now().toISOString() }) as ReachReceipt
  async function sendPermission(message: ReachMessage): Promise<ReachReceipt> {
    const bridge = typeof opts.permissionBridge === "function" ? opts.permissionBridge() : opts.permissionBridge
    if (!bridge) return receipt({ status: "undelivered", reason: "telegram-not-configured" })
    if (opts.alias !== undefined && opts.alias !== (opts.bridgeAlias ?? "default")) {
      return receipt({ status: "undelivered", reason: "alias-not-configured" })
    }
    try {
      const result = await bridge.announce(message.ask!.ref, { text: askText(message) })
      if (result.posted) return receipt({ status: "delivered" })
      if (result.reason === "already-posted") return receipt({ status: "deduped" })
      return receipt({ status: "undelivered", reason: result.reason })
    } catch (err) {
      opts.onError?.(err)
      return receipt({ status: "failed", reason: "telegram-send-failed" })
    }
  }
  return {
    id: opts.id,
    kind: "telegram",
    capabilities: TELEGRAM_REACH_CAPABILITIES,
    /** Only a replaced presentation is retired here: the bridge closes a card
     *  on decided, expired and cancelled by itself. */
    async close(dedupeKey, outcome) {
      if (outcome !== "superseded") return
      const bridge = typeof opts.bridge === "function" ? opts.bridge() : opts.bridge
      const ref = dedupeKey.startsWith("approval:") ? dedupeKey.slice("approval:".length) : undefined
      if (!bridge?.supersede || !ref) return
      await bridge.supersede(ref)
    },
    async send(message) {
      if (message.intent === "ask" && message.dedupeKey === permissionDedupeKey(message.ask?.ref ?? "")) {
        return sendPermission(message)
      }
      const bridge = typeof opts.bridge === "function" ? opts.bridge() : opts.bridge
      if (!bridge) return receipt({ status: "undelivered", reason: "telegram-not-configured" })
      if (opts.alias !== undefined && opts.alias !== (opts.bridgeAlias ?? "default")) {
        return receipt({ status: "undelivered", reason: "alias-not-configured" })
      }
      if (message.intent === "tell") {
        if (!bridge.tell) return receipt({ status: "undelivered", reason: "tell-not-supported" })
        try {
          await bridge.tell(tellText(message))
          return receipt({ status: "delivered" })
        } catch (err) {
          opts.onError?.(err)
          return receipt({ status: "failed", reason: "telegram-send-failed" })
        }
      }
      const ref = message.intent === "ask" ? message.ask?.ref : undefined
      if (!ref) return receipt({ status: "undelivered", reason: "not-an-approval" })
      try {
        const ordinal = message.ordinal ?? 1
        const preface = ordinal > 1 ? reminderPreface(message) : undefined
        const result = await (ordinal > 1
          ? bridge.announce(ref, { ordinal, ...(preface ? { preface } : {}) })
          : bridge.announce(ref))
        if (result.posted) return receipt({ status: "delivered" })
        if (result.reason === "already-posted") return receipt({ status: "deduped" })
        return receipt({ status: "undelivered", reason: result.reason })
      } catch (err) {
        // The bridge's error goes to the daemon log through onError; the
        // receipt keeps a fixed reason so no Telegram text lands in reach.json.
        opts.onError?.(err)
        return receipt({ status: "failed", reason: "telegram-send-failed" })
      }
    },
  }
}
