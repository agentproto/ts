/**
 * Telegram front-end for the approvals engine.
 *
 * Every `approval:requested` whose record lists the `telegram` channel is sent
 * to the configured chat as a card in one of two forms, chosen here at the
 * channel's rendering edge (the engine never sees a form):
 *
 *  - native: the whole request fits on the card, Approve / Refuse buttons;
 *  - page-only: a single Voir button when the card omits part of the request,
 *    the preview asks for `presentation: "webview"`, or it names files the
 *    chat will not receive.
 *
 * A card that points at the page is never sent without one: the page form
 * fails closed, and with no usable `uiBaseUrl` `announce()` REPLIes (the
 * receipt `approval-page-unavailable`): the whole request goes out as
 * successive messages. The last one offers native Approve / Refuse only
 * when the whole preview reached the chat.
 *
 * A tap from an allowed user in that chat decides the approval in-process
 * through the engine's `telegram` channel, so the usual audit trail and the
 * `approval:decided` relay (for example to Bureau) run unchanged, whichever
 * form the card took.
 *
 * Same trust rules as `permission-bridge.ts`: callback data carries an
 * opaque random token (never the approval id), and taps from another user or
 * another chat are refused. When the approval is decided or expires through any
 * other channel, the buttons are stripped and the outcome is appended. A sweep
 * (`reconcileMs`, 30 s by default) closes any card whose request is no longer
 * pending even when its event never reached the bridge; a tap on a card that is
 * no longer answerable says so and decides nothing.
 *
 * Each open card is persisted next to its approval (the engine's generic
 * adapter state, `<id>/adapter-state.json` under this adapter's id; a card
 * written before the extraction is read from its legacy file), so a tap on a
 * card sent before a daemon restart still decides, and a card whose approval
 * was decided while the daemon was down is closed once at `start()`.
 *
 * The card is Telegram HTML (`approval-card-text.ts`): a summary, with every
 * cut announced and pointed at the approval page. The files listed in
 * `preview.attachments` are sent first as real documents or photos
 * (this package's `attachments.ts` over the shared resolver in
 * `@agentproto/reach`) only when `sendAttachments` is on; by default the
 * card just names the files on one `Files:` line.
 *
 * With `announceOnRequested: false` (the REACH router is configured), the
 * bridge no longer posts on `approval:requested` by itself: the router calls
 * `announce(approvalId)` when the route reaches the `telegram` adapter. Cards
 * are still closed on decided and expired, and restored at `start()`, exactly
 * as in the default mode.
 *
 * Relay contract: the host receives raw Telegram updates (for example from a
 * reader that forwards `callback_query` updates to the signed
 * `POST /inbound/:slug` endpoint) and passes them to `handleUpdate()`. The
 * bridge only accepts an owner decision when the update comes through an
 * authorised ingress (own secret, exact bot alias, owner proof), is from the
 * configured owner/chat, and targets the active native card (current token and
 * native message id) with an option that card offered. Replaced, foreign,
 * replayed, or otherwise stale callbacks leave the request intact.
 *
 * Nothing here logs the bot token, a chat id or a user id.
 */

import { randomBytes } from "node:crypto"
import { readFile } from "node:fs/promises"
import { basename } from "node:path"

import {
  humanSize,
  readAttachmentNames,
  resolveAttachments,
  shortName,
  type AttachmentFile,
} from "@agentproto/reach"
import { visiblePreviewText } from "@agentproto/reach/preview"

import { attachmentKind } from "./attachments.js"
import {
  describeApproval,
  describeApprovalMessages,
  escapeHtml,
  htmlToPlain,
  isMailPreview,
  MAX_BODY_CHARS,
  splitCardMessages,
  type AttachmentLine,
  type FileNames,
} from "./approval-card-text.js"
import {
  ADAPTER_ID,
  APPROVAL_CHANNEL,
  type BridgeApprovalEvent,
  type BridgeApprovalEvents,
  type BridgeApprovalsEngine,
  type BridgeApprovalRecord,
  type BridgeTelegramCredsStore,
} from "./host.js"

const CALLBACK_PREFIX = "apr:"
/** Requests whose card is sent verbatim (`announceVerbatim`); the host reserves the kind. */
const VERBATIM_CARD_KIND = "mcp-import"
/** Buttons that are not decisions on the approval: `wt:<waitId>:<option>`
 *  with option `snooze:<id>` or `drop`. They carry the wait's id and are
 *  applied by the host to the judge of the subject. */
const WAIT_CALLBACK_PREFIX = "wt:"
const WAIT_CALLBACK = /^(fu_[a-z0-9]{1,40}):(drop|snooze:[a-z0-9-]{1,16})$/
/** Telegram cuts an inline button's text instead of wrapping it; a "later"
 *  label longer than this is shortened with a visible ellipsis, and each
 *  deferral gets its own row so three of them never share the width. */
const MAX_WAIT_BUTTON_CHARS = 28
const MAX_FORMATTING_ENTITIES = 100
/** The line a card carries when the chat shows the request but cannot decide it. It names the place that can answer — the window
 *  which asked, on this machine — and promises no page: for this card there is none, so naming one would send its reader to a
 *  place that cannot answer. `whole` is what the chat actually got: a card that lost a fragment says so, and never claims the
 *  request was shown here in full. */
const answerWhereOpened = (whole: boolean): string =>
  `${whole ? "This request is shown here in full" : "Part of this request could not be shown here"}, and is not decided from Telegram: answer it in the window that asked for it, on this machine.`

/** How often the open cards are checked against the engine, unless overridden. */
const DEFAULT_RECONCILE_MS = 30_000

/** The page's address with this card's value on it. A base this cannot read is returned as it came: the caller refuses it. */
function withCardKey(url: string, key: string): string {
  try {
    const out = new URL(url)
    out.searchParams.set("k", key)
    return out.toString()
  } catch {
    return url
  }
}

function withPreface(text: string, preface?: string): string {
  return preface ? `${escapeHtml(visiblePreviewText(preface, false, true))}\n\n${text}` : text
}

function waitButtonLabel(label: string): string {
  const flat = label.replace(/\s+/g, " ").trim()
  if (flat.length <= MAX_WAIT_BUTTON_CHARS) return flat
  return `${flat.slice(0, MAX_WAIT_BUTTON_CHARS - 1).trimEnd()}…`
}
/** Older tokens kept per approval so a tap on a replaced card still routes. */
const MAX_PREVIOUS_TOKENS = 8
/** Telegram caps a media caption at 1024 characters. */
const MAX_CAPTION_CHARS = 1024

/** What a card's button carries, as one read of the daemon's settings produced it: the address, or the sentence instead, and
 *  whether the page behind that address decides. One value, so a button never opens a page the door refuses. */
export type PageCarried = { url: string; decides?: boolean } | { refusal: string; decides?: boolean }

export interface ApprovalTelegramBridgeOptions {
  events: BridgeApprovalEvents
  engine: BridgeApprovalsEngine
  telegramCreds: BridgeTelegramCredsStore
  /** Bot credential alias (`telegram_bot_token_set`). */
  alias: string
  /** Chat the cards go to, and the only chat taps are accepted from. */
  chatId: string
  /** Telegram user ids allowed to answer. Required and non-empty. */
  allowedUserIds: readonly string[]
  /** `approvals.humanTelegramIds`, the owner list. When non-empty, a tap
   *  must come from a user in it as well as in `allowedUserIds`. Absent or
   *  empty: only `allowedUserIds` gates. */
  ownerUserIds?: readonly string[]
  /** `approvals.telegramAttachments`: send the files of `preview.attachments`
   *  as documents and photos. Default false: the card only names them. */
  sendAttachments?: boolean
  /** The folder `preview.attachments` names are relative to, for one approval.
   *  Only used when `sendAttachments` is on. Absent, or returning undefined,
   *  means no file is sent and the card says so for each name. */
  attachmentDir?: (approval: { appId?: string; preview: unknown }) => string | undefined | Promise<string | undefined>
  /** What a card's button carries for one approval, as the daemon reads it NOW. A card that announces the page (a cut, more
   *  sections, links or details) or that needs it (`presentation: "webview"`, or files the chat does not receive) carries a Voir
   *  button to it. `decides` says whether the page behind that address can show the request AND decide it; the daemon reads it
   *  with the address, in one read, so the two cannot disagree. Returning undefined, or `{ refusal }`: the page form fails closed
   *  and the whole request goes out as successive messages closed by the native Approve / Refuse, with the receipt
   *  `approval-page-unavailable`. */
  pageUrl?: (approvalId: string) => string | PageCarried | undefined | Promise<string | PageCarried | undefined>
  fetchImpl?: typeof fetch
  onError?: (err: unknown) => void
  /** Default true: every `approval:requested` is announced by the bridge
   *  itself. False: only `announce()` posts (the REACH router decides). */
  announceOnRequested?: boolean
  /** How often the open cards are checked against the engine, so a card whose
   *  request ended without its event reaching the bridge (a lost emit, a close
   *  that failed on the network, an approval that expired while the daemon was
   *  down) is closed anyway. Default 30 s; 0 turns the check off. */
  reconcileMs?: number
  /** Re-presentation answers that are not decisions: `snooze:<id>` ("later")
   *  and `drop`. Absent: cards carry only Approve / Refuse. */
  waitActions?: {
    /** The wait standing for this approval and the buttons to show on its
     *  card right now (none when it has no wait). */
    optionsFor(approvalId: string): { waitId: string; options: readonly { id: string; label: string }[] } | undefined
    /** A tap on one of those buttons, from a user this bridge already
     *  authorised. Resolves with a short acknowledgement for the tap. */
    answer(waitId: string, optionId: string, fromId: string): Promise<{ ok: boolean; message?: string }>
  }
}

/** What a re-presentation adds to a card. */
export interface AnnounceOptions {
  /** 1 (default) for the first presentation, higher for a reminder. */
  ordinal?: number
  /** Text put above the card (age of the request, what it blocks). */
  preface?: string
}

/** Why `announce()` posted nothing. */
export type ApprovalTelegramAnnounceSkip = "not-found" | "not-pending" | "channel-not-listed" | "already-posted"

/** The result of `announce()`. `posted: true` with
 *  `fallback: "approval-page-unavailable"`: the card would have carried a
 *  Voir button (or been page-only) but no approval page
 *  (`approvals.uiBaseUrl`) is configured, so the page form failed closed
 *  and the full text went out in successive messages, the last one with
 *  the native Approve / Refuse, unless part of the text was cut or lost, in
 *  which case no decision button is offered. `fallback:
 *  "approval-page-required"`: the request must be reviewed on the page
 *  (`presentation: "webview"`, or files the chat does not receive) and none is
 *  configured: a notice goes out with NO Approve / Refuse button. */
export type ApprovalTelegramAnnounceResult =
  | { posted: true }
  | { posted: true; fallback: "approval-page-unavailable" }
  | { posted: true; fallback: "approval-page-required" }
  | { posted: false; reason: ApprovalTelegramAnnounceSkip }

export interface ApprovalTelegramBridge {
  start(): void
  stop(): void
  /** Post the card for one approval now. Resolves with whether it posted
   *  and why not; rejects when Telegram refused the card. */
  announce(approvalId: string, options?: AnnounceOptions): Promise<ApprovalTelegramAnnounceResult>
  /** Retire the live card of an approval because a newer presentation
   *  replaces it: buttons stripped, "replaced" appended. Taps on it still
   *  route to the same approval. Nothing happens when no card is live. */
  supersede(approvalId: string): Promise<void>
  /** Post one plain-text line to the cards' chat, HTML escaped (a REACH
   *  `tell`). No buttons, nothing tracked. Rejects when Telegram refused it. */
  tell(text: string): Promise<{ posted: true }>
  /** Feed a raw Telegram update. `handled: true` means it was an approval tap
   *  (decided or refused) and must not be processed any further. */
  handleUpdate(update: unknown): Promise<{ handled: boolean }>
}

interface CardActions {
  approve: boolean
  refuse: boolean
}

/** What the send itself established: which bot carried it, to which chat. Written at send time from the token that
 *  actually posted the message, and never re-read from configuration afterwards — an alias can be repointed, a chat
 *  changed, and a page that cannot read a receipt must refuse rather than guess who the card went to. */
interface CardReceipt {
  botId: string
  chatId: string
  /** A value drawn for this one card, carried by its button and required back at the exchange. A proof of identity says who is
   *  looking, never which request they are looking at; this says which. */
  pageKey: string
  /** The bot credential alias this bridge sends with, so a later reader can resolve today's token for it — for the same bot
   *  only: the alias resolving to another bot is a refusal, not a new bot. */
  alias: string
}

interface Tracked {
  approvalId: string
  ordinal: number
  messageId: number
  text: string
  parseMode?: "HTML"
  /** Verbatim and relay cards only: the `pre` entity holding the requested content or the service text. */
  pre?: { offset: number; length: number }
  actions: CardActions
  receipt?: CardReceipt
}

/** The bot a Telegram token belongs to: the digits before its `:`. Anything else names no bot, and a card sent with it
 *  carries no receipt. */
function botIdOfToken(token: string): string | undefined {
  const match = /^(\d{1,20}):/.exec(token)
  return match?.[1]
}

interface CallbackQuery {
  id: string
  from?: { id?: number | string }
  message?: { message_id?: number; chat?: { id?: number | string } }
  data?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** The documented page-form contract: a requester who knows the preview
 *  cannot be reviewed on a compact card (a long dossier, a form to read)
 *  asks for the page with `presentation: "webview"`. It travels in the
 *  preview, outside the engine, and only this rendering edge reads it. */
function wantsFullPage(preview: unknown): boolean {
  return isRecord(preview) && preview.presentation === "webview"
}

/** A message Telegram no longer has, or already closed: nothing left to retry. */
const MESSAGE_GONE_RE = /message to edit not found|message can't be edited|MESSAGE_ID_INVALID|message is not modified/i
/** A close that keeps failing is retried by the sweep this many times. */
const MAX_CLOSE_TRIES = 120

export function createApprovalTelegramBridge(opts: ApprovalTelegramBridgeOptions): ApprovalTelegramBridge {
  if (opts.allowedUserIds.length === 0) {
    throw new Error("approval-telegram-bridge: allowedUserIds must list at least one Telegram user id")
  }
  const allowed = new Set(opts.allowedUserIds.map(String))
  const owners = new Set((opts.ownerUserIds ?? []).map(String))
  const chatId = String(opts.chatId)
  const doFetch = opts.fetchImpl ?? fetch
  const reportError = opts.onError ?? (() => {})
  const announceOnRequested = opts.announceOnRequested !== false
  const reconcileMs = opts.reconcileMs ?? DEFAULT_RECONCILE_MS

  const byToken = new Map<string, Tracked>()
  const tokenByApproval = new Map<string, string>()
  /** Tokens of replaced cards: a tap still reaches the approval's judge. */
  const replaced = new Map<string, string>()
  const replacedByApproval = new Map<string, string[]>()
  /** Cards whose approval is over but whose message is not closed yet (Telegram
   *  could not be reached): retried by the sweep, their state kept until then. */
  const unclosed = new Map<string, { t: Tracked; status: string; tries: number }>()
  let unsubscribe: (() => void) | undefined
  let timer: ReturnType<typeof setInterval> | undefined

  /** The token for this bridge's alias, resolved once per call so the send and the receipt cannot disagree about which
   *  bot did it. */
  async function botToken(): Promise<string> {
    const creds = await opts.telegramCreds.read(opts.alias)
    if (!creds) throw new Error(`approval-telegram-bridge: no Telegram bot token for alias "${opts.alias}"`)
    return creds.token
  }

  /** A `FormData` body is a file upload (multipart), anything else is JSON. */
  async function callWith(token: string, method: string, body: Record<string, unknown> | FormData): Promise<Record<string, unknown>> {
    const res = await doFetch(
      `https://api.telegram.org/bot${token}/${method}`,
      body instanceof FormData
        ? { method: "POST", body }
        : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
    )
    const json = (await res.json().catch(() => ({}))) as {
      ok?: boolean
      description?: string
      result?: Record<string, unknown>
    }
    if (!res.ok || json.ok !== true) {
      throw new Error(`telegram ${method} failed: ${json.description ?? res.status}`)
    }
    return json.result ?? {}
  }

  async function call(method: string, body: Record<string, unknown> | FormData): Promise<Record<string, unknown>> {
    return callWith(await botToken(), method, body)
  }

  async function tell(text: string): Promise<{ posted: true }> {
    await call("sendMessage", { chat_id: chatId, text: escapeHtml(text), parse_mode: "HTML" })
    return { posted: true }
  }

  function track(token: string, t: Tracked): void {
    byToken.set(token, t)
    tokenByApproval.set(t.approvalId, token)
  }

  function rememberReplaced(approvalId: string, token: string): void {
    replaced.set(token, approvalId)
    const list = [...(replacedByApproval.get(approvalId) ?? []), token].slice(-MAX_PREVIOUS_TOKENS)
    for (const old of (replacedByApproval.get(approvalId) ?? []).filter(x => !list.includes(x))) replaced.delete(old)
    replacedByApproval.set(approvalId, list)
  }

  function dropState(approvalId: string): void {
    try {
      opts.engine.removeAdapterState(approvalId, ADAPTER_ID)
    } catch (err) {
      reportError(err)
    }
  }

  /** Close a card that is over; its state goes only once the message is closed. */
  async function closeForGood(t: Tracked, status: string, tries = 0): Promise<void> {
    unclosed.delete(t.approvalId)
    try {
      await closeMessage(t, status)
    } catch (err) {
      const gone = MESSAGE_GONE_RE.test(err instanceof Error ? err.message : String(err))
      if (!gone) reportError(err)
      if (!gone && tries + 1 < MAX_CLOSE_TRIES) {
        unclosed.set(t.approvalId, { t, status, tries: tries + 1 })
        return
      }
      if (!gone) console.warn(`[approval-telegram-bridge] gave up closing a card after ${MAX_CLOSE_TRIES} attempts; its request is over and this bridge no longer tracks it`)
    }
    dropState(t.approvalId)
  }

  function forget(token: string): Tracked | undefined {
    const t = byToken.get(token)
    if (!t) return undefined
    byToken.delete(token)
    tokenByApproval.delete(t.approvalId)
    for (const old of replacedByApproval.get(t.approvalId) ?? []) replaced.delete(old)
    replacedByApproval.delete(t.approvalId)
    return t
  }

  /** Replace the live card: strip its buttons, keep its token routable. */
  async function supersede(approvalId: string): Promise<void> {
    const token = tokenByApproval.get(approvalId)
    const t = token ? byToken.get(token) : undefined
    if (!token || !t) return
    byToken.delete(token)
    tokenByApproval.delete(approvalId)
    rememberReplaced(approvalId, token)
    try {
      await closeMessage(t, "Replaced by a newer reminder.")
    } catch (err) {
      reportError(err)
    }
  }

  async function closeMessage(t: Tracked, status: string): Promise<void> {
    await call("editMessageText", {
      chat_id: chatId,
      message_id: t.messageId,
      text: `${t.text}\n\n${status}`,
      ...(t.parseMode ? { parse_mode: t.parseMode } : {}),
      // A verbatim or relay card keeps its `pre` entity once closed: no link, no mention, no preview.
      ...(t.pre ? { entities: [{ type: "pre", ...t.pre }], link_preview_options: { is_disabled: true } } : {}),
      reply_markup: { inline_keyboard: [] },
    })
  }

  async function upload(file: AttachmentFile, kind: "photo" | "document", caption: string): Promise<void> {
    const form = new FormData()
    form.set("chat_id", chatId)
    form.set("caption", caption)
    form.set(kind, new Blob([await readFile(file.path)]), basename(file.path))
    await call(kind === "photo" ? "sendPhoto" : "sendDocument", form)
  }

  /** Send the files of `preview.attachments` and return one line per name for
   *  the card: sent, or not sent and why. Never throws. */
  async function sendAttachments(record: BridgeApprovalRecord): Promise<AttachmentLine[]> {
    const listed = readAttachmentNames(record.preview)
    if (!listed.claimed) return []
    let dir: string | undefined
    try {
      dir = await opts.attachmentDir?.(record)
    } catch (err) {
      reportError(err)
    }
    const resolved = await resolveAttachments(listed.names, dir)
    // Seeded in the order of the preview, so the card lists them that way.
    const outcome = new Map<string, AttachmentLine>()
    for (const name of listed.names) outcome.set(shortName(name), { name: shortName(name), problem: "not sent" })
    for (const problem of resolved.problems) outcome.set(problem.name, { name: problem.name, problem: problem.reason })
    for (const file of resolved.files) {
      const kind = await attachmentKind(file)
      const caption = `${record.title} · ${file.name}`.slice(0, MAX_CAPTION_CHARS)
      try {
        try {
          await upload(file, kind, caption)
        } catch (err) {
          // Telegram refuses some images as photos (dimensions, format).
          if (kind !== "photo") throw err
          await upload(file, "document", caption)
        }
        outcome.set(file.name, { name: file.name, sent: { size: humanSize(file.size) } })
      } catch (err) {
        reportError(err)
        outcome.set(file.name, { name: file.name, problem: "Telegram did not accept the file" })
      }
    }
    const lines: AttachmentLine[] = [...outcome.values()]
    for (const problem of listed.problems) lines.push({ name: problem.name, problem: problem.reason })
    return lines
  }

  function cancelledLine(supersedeBy?: string): string {
    return supersedeBy ? "Cancelled: replaced by a newer request." : "Cancelled: nothing was approved."
  }

  function outcomeLine(record: BridgeApprovalRecord): string {
    if (record.status === "expired") return "Expired: nothing was approved."
    if (record.status === "cancelled") return cancelledLine(record.supersedeBy)
    const decision = record.decision
    if (!decision) return `No longer pending (${record.status}).`
    return `${decision.decision === "approved" ? "Approved" : "Denied"} via ${decision.channel}.`
  }

  async function finish(approvalId: string, status: string): Promise<void> {
    const token = tokenByApproval.get(approvalId)
    if (!token) return
    const t = forget(token)
    if (!t) return
    await closeForGood(t, status)
  }

  /** The native Approve / Refuse row, the buttons of the plain card and of
   *  the full-text fallback alike. */
  function nativeKeyboard(token: string): Array<Array<Record<string, unknown>>> {
    return [
      [
        { text: "Approve", callback_data: `${CALLBACK_PREFIX}${token}:a` },
        { text: "Refuse", callback_data: `${CALLBACK_PREFIX}${token}:r` },
      ],
    ]
  }

  /** Send one bounded part of the card, and say which bot carried it: the token used for this send decides that, so the
   *  receipt cannot name a bot the message never went through. */
  async function sendCardPart(
    text: string,
    keyboard: Array<Array<Record<string, unknown>>>,
  ): Promise<{ messageId: number; text: string; parseMode?: "HTML"; botId?: string }> {
    const token = await botToken()
    const botId = botIdOfToken(token)
    const receipt = botId === undefined ? {} : { botId }
    const replyMarkup = { inline_keyboard: keyboard }
    if ((text.match(/<(?!\/)[^>]+>/g) ?? []).length <= MAX_FORMATTING_ENTITIES) {
      try {
        const result = await callWith(token, "sendMessage", {
          chat_id: chatId,
          text,
          parse_mode: "HTML",
          link_preview_options: { is_disabled: true },
          reply_markup: replyMarkup,
        })
        return { messageId: Number(result.message_id), text, parseMode: "HTML", ...receipt }
      } catch (err) {
        if (!/parse|entit|tag/i.test(err instanceof Error ? err.message : "")) throw err
        reportError(err)
      }
    }
    const plain = htmlToPlain(text)
    const result = await callWith(token, "sendMessage", {
      chat_id: chatId, text: plain, reply_markup: replyMarkup, link_preview_options: { is_disabled: true },
    })
    return { messageId: Number(result.message_id), text: plain, ...receipt }
  }

  async function sendCardMessage(text: string, keyboard: Array<Array<Record<string, unknown>>>, pageKey?: string) {
    const parts = htmlToPlain(text).length <= MAX_BODY_CHARS ? [text] : splitCardMessages(text)
    for (const part of parts.slice(0, -1)) await sendCardPart(part, [])
    return sendCardPart(parts.at(-1)!, keyboard)
  }

  /** The "later" and "drop" buttons of a card, when the host offers them. */
  function waitRows(approvalId: string): Array<Array<Record<string, unknown>>> {
    let offer: ReturnType<NonNullable<ApprovalTelegramBridgeOptions["waitActions"]>["optionsFor"]>
    try {
      offer = opts.waitActions?.optionsFor(approvalId)
    } catch (err) {
      reportError(err)
      return []
    }
    if (!offer || offer.options.length === 0) return []
    const waitId = offer.waitId
    const button = (o: { id: string; label: string }) => ({
      text: waitButtonLabel(o.label),
      callback_data: `${WAIT_CALLBACK_PREFIX}${waitId}:${o.id}`,
    })
    const later = offer.options.filter(o => o.id !== "drop").map(o => [button(o)])
    const drop = offer.options.filter(o => o.id === "drop").map(button)
    return [...later, ...(drop.length > 0 ? [drop] : [])]
  }

  async function postCard(
    approvalId: string,
    token: string,
    text: string,
    keyboard: Array<Array<Record<string, unknown>>>,
    actions: CardActions,
    ordinal = 1,
    key?: string,
  ): Promise<void> {
    // The value of THIS card: the button carries it, the receipt keeps it, and the exchange will demand it back.
    const pageKey = key ?? randomBytes(8).toString("hex")
    const sent = await sendCardMessage(text, [...keyboard, ...waitRows(approvalId)], pageKey)
    const receipt = sent.botId === undefined ? undefined : { botId: sent.botId, chatId, alias: opts.alias, pageKey }
    const card = {
      messageId: sent.messageId,
      text: sent.text,
      ...(sent.parseMode ? { parseMode: sent.parseMode } : {}),
      ...(receipt ? { receipt } : {}),
    }
    track(token, { approvalId, ordinal, ...card, actions })
    try {
      opts.engine.putAdapterState(approvalId, ADAPTER_ID, {
        token,
        ordinal,
        ...card,
        actions,
        previousTokens: replacedByApproval.get(approvalId) ?? [],
      })
    } catch (err) {
      reportError(err)
    }
    // Decided elsewhere while the send was in flight: its event found nothing to close.
    const now = opts.engine.get(approvalId)
    if (now && now.status !== "pending") await finish(approvalId, outcomeLine(now))
  }

  /** With no approval page, send successive messages and offer a decision
   *  only when the entire request reached the chat — or, for a request that
   *  must be reviewed elsewhere (`decision: "nowhere"`), send the same
   *  successive messages and never offer one. */
  async function announceByFullText(
    record: BridgeApprovalRecord,
    attachments: readonly AttachmentLine[],
    files: FileNames | undefined,
    token: string,
    present: AnnounceOptions,
    refusal?: string,
    decision: "native" | "nowhere" = "native",
    pageDecides = false,
  ): Promise<ApprovalTelegramAnnounceResult> {
    const { messages, hidden, incomplete: lost } = describeApprovalMessages(record, attachments, files, undefined, refusal)
    messages[0] = withPreface(messages[0]!, present.preface)
    // One body message failing must not leave the request without a way to
    // find it: the failure is reported and the rest still goes out. But a
    // decision is only offered when the whole request reached the chat: a
    // fragment that was capped away (`hidden`) or failed to send is a request
    // nobody has read in full.
    let incomplete = hidden > 0 || lost === true
    for (const body of messages.slice(0, -1)) {
      try {
        await sendCardMessage(body, [])
      } catch (err) {
        incomplete = true
        reportError(err)
      }
    }
    const last = messages[messages.length - 1]!
    if (incomplete) {
      // Cut or lost, and answered elsewhere (`nowhere`): the same closing line as the whole-request case, never the stale
      // instruction to configure a page — there is no page here to configure, and saying so would send someone nowhere. Only
      // where the page can answer: without it, the line that stands is the one this card always carried.
      const lost = "<b>Cannot be decided from Telegram.</b> Part of this request was cut or could not be sent"
      const why = refusal ? `. ${escapeHtml(refusal)}` : ""
      const elsewhere = decision === "nowhere" && pageDecides
      const closing = elsewhere
        ? `${lost}${why}.\n\n${answerWhereOpened(false)}`
        : `${lost}${why || ", and no approval page is configured. Configure approvals.uiBaseUrl, or decide it on another channel."}`
      await postCard(record.id, token, `${last}\n\n${closing}`, [], { approve: false, refuse: false }, present.ordinal ?? 1)
      if (elsewhere) return { posted: true }
      return refusal ? { posted: true } : { posted: true, fallback: "approval-page-unavailable" }
    }
    if (decision === "nowhere") {
      // Nothing is offered here, and nothing is promised: the request reached the chat in full, and the line under it says
      // where it is answered instead of naming a page that does not exist. That place is the window which asked, on this
      // machine — not the page — so the sentence holds whether the setting is on or off, and it is the one this card carried
      // before the page could decide anything: the setting is judged on the cut card above, never here.
      await postCard(record.id, token, `${last}\n\n${answerWhereOpened(true)}`, [], { approve: false, refuse: false }, present.ordinal ?? 1)
      return { posted: true }
    }
    await postCard(record.id, token, last, nativeKeyboard(token), { approve: true, refuse: true }, present.ordinal ?? 1)
    return refusal ? { posted: true } : { posted: true, fallback: "approval-page-unavailable" }
  }

  /** The card of a request whose content is authorised exactly as shown: plain text (no `parse_mode`),
   *  the content in one `pre` entity, no link preview, no extra button, never cut and never split. A
   *  card that does not fit is not sent at all. */
  async function announceVerbatim(record: BridgeApprovalRecord, ordinal: number): Promise<ApprovalTelegramAnnounceResult> {
    const preview = isRecord(record.preview) ? record.preview : {}
    const { act, block } = preview
    if (typeof act !== "string" || typeof block !== "string") throw new Error("approval-telegram-bridge: this card has no content to show")
    const text = `${act}\n\n${block}`
    if (text.length > MAX_BODY_CHARS) throw new Error("approval-telegram-bridge: the content does not fit on one card, so no card is sent")
    const pre = { offset: act.length + 2, length: block.length }
    const token = randomBytes(6).toString("hex")
    const result = await call("sendMessage", {
      chat_id: chatId,
      text,
      entities: [{ type: "pre", ...pre }],
      link_preview_options: { is_disabled: true },
      reply_markup: { inline_keyboard: nativeKeyboard(token) },
    })
    const messageId = Number(result.message_id)
    const actions = { approve: true, refuse: true }
    track(token, { approvalId: record.id, ordinal, messageId, text, pre, actions })
    try {
      opts.engine.putAdapterState(record.id, ADAPTER_ID, { token, ordinal, messageId, text, pre, actions, previousTokens: replacedByApproval.get(record.id) ?? [] })
    } catch (err) {
      reportError(err)
    }
    const now = opts.engine.get(record.id)
    if (now && now.status !== "pending") await finish(record.id, outcomeLine(now))
    return { posted: true }
  }

  async function announce(approvalId: string, present: AnnounceOptions = {}): Promise<ApprovalTelegramAnnounceResult> {
    const record = opts.engine.get(approvalId)
    if (!record) return { posted: false, reason: "not-found" }
    if (record.status !== "pending") return { posted: false, reason: "not-pending" }
    if (!record.channels.includes(APPROVAL_CHANNEL)) return { posted: false, reason: "channel-not-listed" }
    if (record.kind === VERBATIM_CARD_KIND) return announceVerbatim(record, present.ordinal ?? 1)
    if (record.kind === "mcp-input-required") {
      const preview = (record.preview && typeof record.preview === "object" && !Array.isArray(record.preview))
        ? (record.preview as Record<string, unknown>) : {}
      const act = typeof preview.act === "string" ? preview.act : record.title
      const serviceText = typeof preview.serviceText === "string" ? preview.serviceText : ""
      const serviceLabel = "Service question:"
      const text = serviceText ? `${act}\n\n${serviceLabel}\n${serviceText}` : act
      const offset = serviceText ? (`${act}\n\n${serviceLabel}\n`).length : 0
      const entities = serviceText ? [{ type: "pre" as const, offset, length: serviceText.length }] : undefined
      const token = randomBytes(6).toString("hex")
      const body: Record<string, unknown> = {
        chat_id: chatId,
        text,
        link_preview_options: { is_disabled: true },
        reply_markup: { inline_keyboard: nativeKeyboard(token) },
      }
      if (entities) body.entities = entities
      const result = await call("sendMessage", body)
      const messageId = Number(result.message_id)
      const pre = serviceText ? { offset, length: serviceText.length } : undefined
      track(token, { approvalId, ordinal: present.ordinal ?? 1, messageId, text, ...(pre ? { pre } : {}), actions: { approve: true, refuse: true } })
      try {
        opts.engine.putAdapterState(approvalId, ADAPTER_ID, { token, ordinal: present.ordinal ?? 1, messageId, text, ...(pre ? { pre } : {}), actions: { approve: true, refuse: true }, previousTokens: replacedByApproval.get(approvalId) ?? [] })
      } catch (err) { reportError(err) }
      const now = opts.engine.get(approvalId)
      if (now && now.status !== "pending") await finish(approvalId, outcomeLine(now))
      return { posted: true }
    }
    // The card's form, decided here alone (the engine is form-blind):
    //  - page-only when the substance is not on the card: the preview asks
    //    for the page (`presentation: "webview"`), or names files the chat
    //    will not receive (they can only be reviewed on the page);
    //  - Voir alone when the renderer left something off the card;
    //  - a card that needs the page with none configured: the page form
    //    fails closed, the full text goes out in successive messages and
    //    the last one carries the native Approve / Refuse.
    const page = await opts.pageUrl?.(record.id)
    const pageUrl = typeof page === "string" ? page : page !== undefined && "url" in page ? page.url : undefined
    const refusal = page !== undefined && typeof page === "object" && "refusal" in page ? page.refusal : undefined
    // Read with the address, never apart: the same settings decide what the button offers and what the door accepts.
    const pageDecides = typeof page === "object" && page !== null && page.decides === true
    const readNames = readAttachmentNames(record.preview)
    const listed = opts.sendAttachments === true ? undefined : readNames
    const files: FileNames | undefined = listed?.claimed
      ? { names: listed.names, more: Number(listed.problems.map(p => /^(\d+) more$/.exec(p.name)?.[1]).find(Boolean) ?? 0) }
      : undefined
    const pageOnly = wantsFullPage(record.preview) || (listed?.claimed === true && !isMailPreview(record.preview))
    const token = randomBytes(6).toString("hex")
    // One value for this card: it travels in the button and is required back, so a proof of identity for one request cannot open
    // another — `initData` says who is looking, not which request they are looking at.
    const cardKey = randomBytes(8).toString("hex")
    const attachments = opts.sendAttachments === true ? await sendAttachments(record) : []
    let truncated = false
    const body = describeApproval(record, attachments, files, () => { truncated = true })
    // A request that MUST be read in full, with no page that can show it: the
    // chat is the only place left. The whole request goes out here, in
    // successive messages, with no decision button, and the last one says
    // where it is answered. It stays pending.
    if (pageOnly && !pageUrl) {
      present = refusal
        ? { ...present, preface: present.preface ? `${present.preface}\n\n${refusal}` : refusal }
        : present
      const result = await announceByFullText(record, attachments, files, token, present, refusal, "nowhere", pageDecides)
      return refusal ? result : { posted: true, fallback: "approval-page-required" }
    }
    if (refusal) {
      present = { ...present, preface: present.preface ? `${present.preface}\n\n${refusal}` : refusal }
      return announceByFullText(record, attachments, files, token, present, refusal, "native", pageDecides)
    }
    if (truncated && !pageUrl) {
      return announceByFullText(record, attachments, files, token, present, undefined, "native", pageDecides)
    }
    const text = withPreface(body, present.preface)
    // A Mini App button, when the page decides and the chat is private: anywhere else Telegram will not open one, and a plain
    // link there would open a page that cannot present anybody's identity.
    const pageButton =
      pageDecides && /^\d{1,20}$/.test(chatId) && pageUrl !== undefined
        ? { text: "Voir", web_app: { url: withCardKey(pageUrl, cardKey) } }
        : { text: "Voir", url: pageUrl }
    const cardKeyboard = pageOnly || truncated ? [[pageButton]] : nativeKeyboard(token)
    await postCard(
      approvalId,
      token,
      text,
      cardKeyboard,
      pageOnly || truncated ? { approve: false, refuse: false } : { approve: true, refuse: true },
      present.ordinal ?? 1,
      cardKey,
    )
    return { posted: true }
  }

  /** This adapter's persisted card state, validated: the engine treats the
   *  state as opaque JSON, so a malformed file is skipped here rather than
   *  trusted (same policy the host's loader applied when it owned the shape). */
  function cardStateOf(
    state: unknown,
  ): { token: string; ordinal: number; messageId: number; text: string; parseMode?: "HTML"; pre?: { offset: number; length: number }; actions: CardActions; previousTokens: string[]; receipt?: CardReceipt } | undefined {
    if (state === null || typeof state !== "object" || Array.isArray(state)) return undefined
    const s = state as Record<string, unknown>
    if (typeof s.token !== "string" || s.token === "") return undefined
    if (typeof s.messageId !== "number" || !Number.isFinite(s.messageId)) return undefined
    if (typeof s.text !== "string") return undefined
    if (s.parseMode !== undefined && s.parseMode !== "HTML") return undefined
    // A receipt is read only when it is complete: half a receipt names nobody, and the page refuses without one.
    const rawReceipt = isRecord(s.receipt) ? (s.receipt as Record<string, unknown>) : undefined
    const receipt =
      typeof rawReceipt?.botId === "string" && /^\d{1,20}$/.test(rawReceipt.botId) &&
      typeof rawReceipt.chatId === "string" && rawReceipt.chatId.trim() !== "" &&
      typeof rawReceipt.alias === "string" && rawReceipt.alias.trim() !== "" &&
      typeof rawReceipt.pageKey === "string" && /^[a-f0-9]{8,64}$/.test(rawReceipt.pageKey)
        ? { botId: rawReceipt.botId, chatId: rawReceipt.chatId, alias: rawReceipt.alias, pageKey: rawReceipt.pageKey }
        : undefined
    const rawActions = isRecord(s.actions) ? (s.actions as Record<string, unknown>) : undefined
    // Legacy cards (before action tracking) default to the native approve/refuse
    // pair; active-token and message-id checks still apply to them.
    const actions: CardActions = rawActions
      ? { approve: rawActions.approve === true, refuse: rawActions.refuse === true }
      : { approve: true, refuse: true }
    return {
      token: s.token,
      ordinal: typeof s.ordinal === "number" && Number.isInteger(s.ordinal) && s.ordinal >= 1 ? s.ordinal : 1,
      messageId: s.messageId,
      text: s.text,
      ...(s.parseMode === "HTML" ? { parseMode: "HTML" as const } : {}),
      ...(isRecord(s.pre) && typeof s.pre.offset === "number" && typeof s.pre.length === "number" ? { pre: { offset: s.pre.offset, length: s.pre.length } } : {}),
      actions,
      previousTokens: Array.isArray(s.previousTokens) ? s.previousTokens.filter((x): x is string => typeof x === "string").slice(-MAX_PREVIOUS_TOKENS) : [],
      ...(receipt ? { receipt } : {}),
    }
  }

  /** Cards persisted by an earlier run: a still-pending approval is tracked
   *  again; anything else gets its message closed once and its state removed.
   *  Both layouts are read: the generic `adapter-state.json` and the legacy
   *  single-adapter file written before the extraction. */
  async function restoreCards(): Promise<void> {
    for (const entry of opts.engine.listAdapterStates(ADAPTER_ID)) {
      const card = cardStateOf(entry.state)
      if (!card) continue
      const t: Tracked = {
        approvalId: entry.approvalId,
        ordinal: card.ordinal,
        messageId: card.messageId,
        text: card.text,
        ...(card.parseMode === "HTML" ? { parseMode: "HTML" as const } : {}),
        ...(card.pre ? { pre: card.pre } : {}),
        actions: card.actions,
        ...(card.receipt ? { receipt: card.receipt } : {}),
      }
      const record = opts.engine.get(entry.approvalId)
      if (record && record.status === "pending") {
        if (!tokenByApproval.has(entry.approvalId)) {
          track(card.token, t)
          for (const old of card.previousTokens) rememberReplaced(entry.approvalId, old)
        }
        continue
      }
      await closeForGood(t, record ? outcomeLine(record) : "No longer pending.")
    }
  }

  /** Close every open card whose request is no longer pending, whatever the
   *  reason and whether or not its event arrived: the engine is the authority.
   *  Run by the sweep at `reconcileMs`, and by nothing else — a card is always
   *  closed on its own event first, so this only catches what was missed. */
  async function reconcile(): Promise<void> {
    for (const { t, status, tries } of [...unclosed.values()]) await closeForGood(t, status, tries)
    for (const approvalId of [...tokenByApproval.keys()]) {
      let record: BridgeApprovalRecord | undefined
      try {
        record = opts.engine.get(approvalId)
      } catch (err) {
        reportError(err)
        continue
      }
      if (record && record.status === "pending") continue
      try {
        await finish(approvalId, record ? outcomeLine(record) : "No longer pending.")
      } catch (err) {
        reportError(err)
      }
    }
  }

  async function answer(queryId: string, text: string): Promise<void> {
    try {
      await call("answerCallbackQuery", { callback_query_id: queryId, text })
    } catch (err) {
      reportError(err)
    }
  }

  return {
    tell,
    start() {
      if (unsubscribe) return
      unsubscribe = opts.events.onAny(raw => {
        // The host delivers every session event; this adapter reads only the
        // approval ones, in the shapes `BridgeApprovalEvent` mirrors.
        const ev = raw as BridgeApprovalEvent
        if (ev.type === "approval:requested") {
          if (announceOnRequested) announce(ev.approvalId).then(result => {
            if ("fallback" in result && result.fallback === "approval-page-required") {
              reportError(new Error(`approval ${ev.approvalId} must be reviewed on the approval page but approvals.uiBaseUrl is not set: it cannot be decided from Telegram`))
            } else if ("fallback" in result && result.fallback === "approval-page-unavailable") {
              reportError(new Error(`approval ${ev.approvalId} announced without the approval page (approvals.uiBaseUrl): full text sent in successive messages, decide on the last one`))
            }
          }).catch(reportError)
        } else if (ev.type === "approval:decided") {
          finish(ev.approvalId, `${ev.decision === "approved" ? "Approved" : "Denied"} via ${ev.channel}.`).catch(
            reportError,
          )
        } else if (ev.type === "approval:expired") {
          finish(ev.approvalId, "Expired: nothing was approved.").catch(reportError)
        } else if (ev.type === "approval:cancelled") {
          finish(ev.approvalId, cancelledLine(ev.supersedeBy)).catch(reportError)
        }
      })
      restoreCards().catch(reportError)
      // A card whose request ended without its event reaching the bridge is
      // closed by the sweep, never left with its buttons.
      if (reconcileMs > 0) {
        timer = setInterval(() => void reconcile().catch(reportError), reconcileMs)
        timer.unref?.()
      }
    },

    async announce(approvalId, present) {
      // A card already open for it (sent earlier, or restored at start).
      const liveToken = tokenByApproval.get(approvalId)
      if (liveToken) {
        const live = byToken.get(liveToken)
        if (!live || (present?.ordinal ?? 1) <= live.ordinal) return { posted: false, reason: "already-posted" }
        // A newer presentation: the live card is replaced, never doubled.
        await supersede(approvalId)
      }
      return announce(approvalId, present)
    },

    supersede,

    stop() {
      unsubscribe?.()
      unsubscribe = undefined
      if (timer) clearInterval(timer)
      timer = undefined
      unclosed.clear()
      byToken.clear()
      tokenByApproval.clear()
      replaced.clear()
      replacedByApproval.clear()
    },

    async handleUpdate(update) {
      const cq = (update as { callback_query?: CallbackQuery } | null)?.callback_query
      if (!cq || typeof cq.data !== "string") return { handled: false }
      const isWaitTap = cq.data.startsWith(WAIT_CALLBACK_PREFIX)
      if (!isWaitTap && !cq.data.startsWith(CALLBACK_PREFIX)) return { handled: false }

      const fromId = cq.from?.id !== undefined ? String(cq.from.id) : ""
      const fromChat = cq.message?.chat?.id !== undefined ? String(cq.message.chat.id) : ""
      if (!allowed.has(fromId) || (owners.size > 0 && !owners.has(fromId)) || fromChat !== chatId) {
        await answer(cq.id, "You can't answer this request here.")
        return { handled: true }
      }

      if (isWaitTap) {
        // "Later" / "Drop it": not decisions. Applied by the host to the
        // judge of the subject, whichever presentation the button was on.
        const m = WAIT_CALLBACK.exec(cq.data.slice(WAIT_CALLBACK_PREFIX.length))
        if (!m || !opts.waitActions) {
          await answer(cq.id, "Already handled or expired.")
          return { handled: true }
        }
        let result: { ok: boolean; message?: string }
        try {
          result = await opts.waitActions.answer(m[1]!, m[2]!, fromId)
        } catch (err) {
          reportError(err)
          result = { ok: false }
        }
        await answer(cq.id, result.message ?? (result.ok ? "Done" : "Could not apply (already resolved?)"))
        return { handled: true }
      }

      const [token, choice] = cq.data.slice(CALLBACK_PREFIX.length).split(":")
      const live = token ? byToken.get(token) : undefined
      const messageId = cq.message?.message_id
      const messageMatches = live !== undefined && typeof messageId === "number" && messageId === live.messageId
      const optionOffered = live !== undefined && ((choice === "a" && live.actions.approve) || (choice === "r" && live.actions.refuse))
      if (!live || !messageMatches || (choice !== "a" && choice !== "r") || !optionOffered) {
        await answer(cq.id, "This request is no longer available on this message.")
        return { handled: true }
      }

      const approve = choice === "a"
      let decided = false
      let retryable = false
      try {
        // The `approval:decided` event closes the message (and forgets the token).
        await opts.engine.decideByChannel(live.approvalId, approve ? "approve" : "deny", APPROVAL_CHANNEL, {
          ipAddress: "telegram",
          userAgent: "agentproto-approval-telegram-bridge",
          actorId: fromId,
        })
        decided = true
      } catch (err) {
        reportError(err)
        const now = opts.engine.get(live.approvalId)
        // A transient error on a still-valid, still-current card keeps it answerable.
        if (now?.status === "pending" && tokenByApproval.get(live.approvalId) === token) {
          retryable = true
        } else {
          const left = forget(token!)
          if (left) await closeForGood(left, now ? outcomeLine(now) : "No longer pending.")
        }
      }
      await answer(cq.id, decided ? (approve ? "Approved." : "Declined.") : retryable ? "Decision not saved. Try again." : "This request is no longer available on this message.")
      return { handled: true }
    },
  }
}
