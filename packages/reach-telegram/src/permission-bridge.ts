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
 *
 * A card that can no longer be answered must stop looking answerable. It is
 * closed — buttons stripped, one line appended, `Expired or cancelled: nothing
 * was launched.` — on `session:permission-resolved` (answered elsewhere, or
 * cancelled with its session) and by the sweep: every `reconcileMs` (30 s by
 * default) the open cards are checked against the inbox, so a request that
 * went away without an event still closes its card. A tap on a closed card
 * answers `No longer pending.` and decides nothing.
 *
 * With `cards` (the daemon passes a file store, `permission-cards.ts` in the
 * runtime), the open cards are written beside the daemon's state and read back
 * at `start()`: a request decided or gone while the daemon was down is closed
 * once on the next start, and a card still pending is tracked again, so a tap
 * on a message sent before the restart still answers. Without it the cards live
 * in memory only and a restart orphans every one of them — a dead card that
 * nothing can close. A card whose message is gone (deleted in the chat) is
 * dropped rather than retried for ever.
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
/** Appended to a card that can no longer be answered. */
const CLOSED_LINE = "Expired or cancelled: nothing was launched."
/** What a tap on a closed card is told: the same fact, and that it did nothing. */
export const DEAD_CARD_ANSWER = "No longer pending."
/** Closing line when the request is gone and how it ended is not known: it may
 *  have been approved, so nothing is claimed. */
export const GONE_LINE = "No longer pending."
/** A close that keeps failing is retried by the sweep this many times. */
const MAX_CLOSE_TRIES = 120
/** How many cards this bridge does not hold (another scope, none, or another daemon's) are carried across a write
 *  unchanged. Bounded so the file cannot grow without end; the most recently written are the ones kept. */
const MAX_KEPT_CARDS = 50
/** How often the open cards are checked against the inbox, unless overridden. */
const DEFAULT_RECONCILE_MS = 30_000

/** One open card, as it is remembered between runs. */
export interface StoredPermissionCard {
  permissionId: string
  token: string
  messageId: number
  text: string
  /** The alias, chat and bot the message belongs to: a message id means nothing
   *  elsewhere. A card without it, or from another one, is never edited. */
  scope?: string
}

/** Where the open cards are remembered. Absent: memory only, and a daemon
 *  restart orphans every card (it keeps its buttons for ever). */
export interface PermissionCardStore {
  load(): Promise<readonly StoredPermissionCard[]>
  save(cards: readonly StoredPermissionCard[]): Promise<void>
  /** Rejects when nothing was written. Read, compute and write as ONE step no other writer can interleave. Two bridges (or two daemons) sharing a store would
   *  otherwise each read, each compute from their own state, and the last write would win: a card opened by one is lost, a
   *  card closed by the other comes back. Absent: `load`/`save` are used as they are, which is exact for a memory store. */
  merge?(compute: (current: readonly StoredPermissionCard[]) => readonly StoredPermissionCard[]): Promise<void>
}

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
  /** Where the open cards are remembered, so a restart can still close a card
   *  whose request is gone. Absent: memory only. */
  cards?: PermissionCardStore
  /** How often the open cards are checked against the inbox, so a request that
   *  lapsed without an event still closes its card. Default 30 s; 0 turns the
   *  check off. */
  reconcileMs?: number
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
  /** Close every open card whose request is no longer parked. Run on `start()`
   *  and by the sweep; exposed so a host can force it (tests, a manual tick). */
  reconcile(): Promise<void>
  /** Feed a raw Telegram update. `handled: true` means it was a permission
   *  tap (answered or refused) and must not be processed any further. */
  handleUpdate(update: unknown): Promise<{ handled: boolean }>
}

interface Tracked {
  permissionId: string
  messageId: number
  text: string
  scope: string
}

interface CallbackQuery {
  id: string
  from?: { id?: number | string }
  message?: { message_id?: number; chat?: { id?: number | string } }
  data?: string
}

/** A card whose message Telegram no longer has: nothing left to edit, so the
 *  record is dropped instead of retried on every tick. */
const MESSAGE_GONE_RE = /message to edit not found|message can't be edited|MESSAGE_ID_INVALID|message is not modified/i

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

/** A remembered card, validated: the store is a file on disk, so a damaged or
 *  hand-edited entry is skipped rather than trusted. */
function cardOf(value: unknown): StoredPermissionCard | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined
  const c = value as Record<string, unknown>
  if (typeof c.permissionId !== "string" || c.permissionId === "") return undefined
  if (typeof c.token !== "string" || c.token === "") return undefined
  if (typeof c.messageId !== "number" || !Number.isFinite(c.messageId)) return undefined
  if (typeof c.text !== "string" || c.text === "") return undefined
  return { permissionId: c.permissionId, token: c.token, messageId: c.messageId, text: c.text, ...(typeof c.scope === "string" ? { scope: c.scope } : {}) }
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
  const reconcileMs = opts.reconcileMs ?? DEFAULT_RECONCILE_MS

  /** What a card sent now belongs to. The bot is the numeric part of its token: the same alias may be given another bot, while
   *  a renewed token keeps its number. */
  async function currentScope(): Promise<string> {
    const creds = await opts.telegramCreds.read(opts.alias)
    if (!creds) throw new Error(`permission-telegram-bridge: no Telegram bot token for alias "${opts.alias}"`)
    return JSON.stringify([opts.alias, chatId, creds.token.split(":")[0]])
  }

  /** Every token this bridge took in charge: what the file holds besides these is someone else's, and is left there. */
  const seen = new Set<string>()
  let restored = false
  const byToken = new Map<string, Tracked>()
  const tokenByPermission = new Map<string, string>()
  /** Cards whose request is over but whose message is not closed yet: no longer
   *  answerable, still remembered, retried by the sweep. */
  const closing = new Map<string, { t: Tracked; status: string; tries: number; busy: boolean }>()
  let stopped = false
  let unsubscribe: (() => void) | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  /** Writes are queued so two closes in flight cannot interleave their file. */
  let writing: Promise<unknown> = Promise.resolve()
  /** The last write did not go through: the file is behind what this bridge holds, until the sweep writes it. */
  let unsaved = false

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

  /** The open cards this bridge holds, as the store keeps them. */
  function remembered(): StoredPermissionCard[] {
    const over = [...closing.entries()].map(([token, c]) => ({ token, ...c.t }))
    return [...over, ...[...byToken.entries()].map(([token, t]) => ({ token, ...t }))]
  }

  /** Persist the open cards. Best-effort: a store that fails to write costs the
   *  next restart's replay, never the running bridge. */
  function persist(): Promise<void> {
    const store = opts.cards
    // After stop() the maps are empty: saving them would erase the open cards.
    if (!store || stopped) return Promise.resolve()
    const snapshot = remembered()
    const known = new Set(seen)
    // Read at each write, not once at start: another daemon may have opened or closed cards since, and a restore that failed
    // has not read its own yet. They go first, so the bound drops the oldest. A store that can do it atomically computes from
    // the version it read inside its own lock, so two writers cannot overwrite each other's work.
    const merged = (current: readonly StoredPermissionCard[]): StoredPermissionCard[] => {
      const others = current.flatMap(entry => {
        const card = cardOf(entry)
        return card && !known.has(card.token) ? [card] : []
      })
      return [...others.slice(-MAX_KEPT_CARDS), ...snapshot]
    }
    const write = async (): Promise<void> => {
      if (store.merge) await store.merge(merged)
      else await store.save(merged(await store.load()))
    }
    const next = writing.then(write).then(
      () => void (unsaved = false),
      err => {
        unsaved = true
        reportError(err)
      },
    )
    writing = next
    return next
  }

  function track(token: string, t: Tracked): void {
    seen.add(token)
    byToken.set(token, t)
    tokenByPermission.set(t.permissionId, token)
  }

  function forget(token: string): Tracked | undefined {
    const t = byToken.get(token)
    if (!t) return undefined
    byToken.delete(token)
    tokenByPermission.delete(t.permissionId)
    return t
  }

  /** Strip the buttons and append the closing line. A message Telegram no
   *  longer has is not an error worth keeping: it is gone either way. */
  async function closeMessage(token: string, t: Tracked, status: string): Promise<void> {
    // Another bot answers to this alias now: that number is one of ITS messages. The card stays in the file, unheld, for
    // the day its bot is back.
    if (t.scope !== (await currentScope())) {
      seen.delete(token)
      return
    }
    try {
      await call("editMessageText", {
        chat_id: chatId,
        message_id: t.messageId,
        text: `${t.text}\n\n${status}`,
        reply_markup: { inline_keyboard: [] },
      })
    } catch (err) {
      if (!MESSAGE_GONE_RE.test(err instanceof Error ? err.message : String(err))) throw err
    }
  }

  /** Close one card, and keep it for the sweep when Telegram cannot be reached. */
  async function closeCard(token: string): Promise<void> {
    const c = closing.get(token)
    if (!c || c.busy) return
    c.busy = true
    c.tries += 1
    try {
      await closeMessage(token, c.t, c.status)
      closing.delete(token)
    } catch (err) {
      reportError(err)
      if (c.tries >= MAX_CLOSE_TRIES) {
        closing.delete(token)
        // It stays on screen with its buttons; nothing else here can be done about it, and the card's content has no place in
        // a log line.
        console.warn(
          `[permission-telegram-bridge] gave up closing a card after ${MAX_CLOSE_TRIES} attempts; its request is over and this bridge no longer tracks it`,
        )
      }
    } finally {
      c.busy = false
    }
    await persist()
  }

  function startClosing(token: string, t: Tracked, status: string): void {
    seen.add(token)
    closing.set(token, { t, status, tries: 0, busy: false })
  }

  async function announce(permissionId: string, content?: { text: string }): Promise<PermissionTelegramAnnounceResult> {
    if (tokenByPermission.has(permissionId)) return { posted: false, reason: "already-posted" }
    const p = opts.registry.listPendingPermissions().find(x => x.id === permissionId)
    if (!p) return { posted: false, reason: "not-pending" }
    const token = randomBytes(6).toString("hex")
    const text = content ? content.text.slice(0, MAX_BODY_CHARS) : describe(p)
    const scope = await currentScope()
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
    track(token, { permissionId, messageId, text, scope })
    await persist()
    return { posted: true }
  }

  async function onResolved(permissionId: string, decision: string): Promise<void> {
    const token = tokenByPermission.get(permissionId)
    if (!token) return
    const t = forget(token)
    if (!t) return
    startClosing(token, t, decision === "cancelled" ? CLOSED_LINE : `Resolved elsewhere: ${decision}.`)
    await closeCard(token)
  }

  /** Close every open card the inbox no longer lists. The inbox is the
   *  authority: a request answered elsewhere, cancelled with its session, or
   *  dropped for any other reason closes its card here, whether or not the
   *  event that should have done it arrived. */
  async function reconcile(): Promise<void> {
    // A restore that could not read the bot's token or the file is tried again.
    if (!restored && unsubscribe) await restore()
    // Without this, a card whose write failed would be unknown to the next run unless another card happened to be written.
    if (unsaved) await persist()
    for (const token of [...closing.keys()]) await closeCard(token)
    if (byToken.size === 0) return
    let parked: Set<string>
    try {
      parked = new Set(opts.registry.listPendingPermissions().map(p => p.id))
    } catch (err) {
      reportError(err)
      return
    }
    const dead = [...byToken.entries()].filter(([, t]) => !parked.has(t.permissionId))
    if (dead.length === 0) return
    for (const [token, t] of dead) {
      // Its event may have closed it while an earlier one was being closed.
      if (!forget(token)) continue
      startClosing(token, t, GONE_LINE)
      await closeCard(token)
    }
  }

  /** Cards written by an earlier run: one still pending is tracked again, one
   *  whose request is gone is closed once. */
  async function restore(): Promise<void> {
    const store = opts.cards
    if (!store) return
    let scope: string
    let stored: readonly StoredPermissionCard[]
    try {
      scope = await currentScope()
      // Cards of another scope, or of none, are never edited from here; `persist` leaves them in the file.
      stored = (await store.load()).flatMap(entry => {
        const card = cardOf(entry)
        return card && card.scope === scope && !seen.has(card.token) ? [card] : []
      })
    } catch (err) {
      reportError(err)
      return
    }
    if (stored.length === 0) {
      restored = true
      return
    }
    let parked: Set<string>
    try {
      parked = new Set(opts.registry.listPendingPermissions().map(p => p.id))
    } catch (err) {
      // The inbox cannot be read: keep the cards where they are, never close a
      // card on a guess.
      reportError(err)
      return
    }
    restored = true
    const dead: string[] = []
    for (const card of stored) {
      const t = { permissionId: card.permissionId, messageId: card.messageId, text: card.text, scope }
      if (!parked.has(card.permissionId)) {
        startClosing(card.token, t, GONE_LINE)
        dead.push(card.token)
      } else if (!tokenByPermission.has(card.permissionId)) track(card.token, t)
    }
    for (const token of dead) await closeCard(token)
    await persist()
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
      stopped = false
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
      // Replay first: a card whose request is gone is closed once here, before
      // the sweep and before any tap can reach it.
      restore().catch(reportError)
      if (reconcileMs > 0) {
        timer = setInterval(() => void reconcile().catch(reportError), reconcileMs)
        timer.unref?.()
      }
    },

    stop() {
      unsubscribe?.()
      unsubscribe = undefined
      if (timer) clearInterval(timer)
      timer = undefined
      stopped = true
      restored = false
      seen.clear()
      closing.clear()
      byToken.clear()
      tokenByPermission.clear()
      // The store is left as it is: the cards are still in the chat, and the
      // next start reconciles them.
    },

    announce,

    reconcile,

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
        await answer(cq.id, DEAD_CARD_ANSWER)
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
      await answer(cq.id, ok ? (approve ? "Allowed" : "Rejected") : DEAD_CARD_ANSWER)
      startClosing(token!, t, ok ? (approve ? "Allowed once." : "Rejected: nothing was sent.") : GONE_LINE)
      await closeCard(token!)
      return { handled: true }
    },
  }
}
