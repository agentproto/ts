/**
 * The second body of `POST /apps/:appId/link-auth`: a page opened from a card, with no link token.
 *
 * A card's button opens the approval page as a Telegram Mini App. That page has the signed `initData` of whoever opened it and
 * nothing else: no link token was minted for it, so the link exchange cannot be its door. This is that door, and it is narrower
 * than the link one — it is accepted for the approval page's app only, it anchors on the receipt the daemon wrote when it sent
 * the card (which bot, to which conversation) instead of on a link, and everything it mints opens exactly two routes: reading
 * that one act, and deciding it.
 *
 * The body says which form it is. A body carrying a link token and an approval id, or a field nobody asked for, is refused: two
 * readings of one request is how a door ends up wider than it looks.
 *
 * The exchange itself (order of the brake, the proof, the identity, the act) is `approvals/page-authorize.ts`. This module reads
 * the request, resolves the card's bot, calls it, and, on success only, mints the session and returns the act's hash.
 */

import type { ServerResponse } from "node:http"

import { DEFAULT_INIT_DATA_MAX_AGE_SECONDS } from "../../apps/link-auth.js"
import { currentApprovalPageApp } from "../../apps/link-gate.js"
import { mintAppLinkSessionToken, PAGE_ONLY_CLAIM, PAGE_ONLY_VALUE } from "../../apps/link-token.js"
import { authorizePageExchange, PAGE_REFUSAL, PAGE_TOO_MANY } from "../../approvals/page-authorize.js"
import { createPageAttempts, type PageAttempts } from "../../approvals/page-attempts.js"
import { validateTelegramInitData } from "../../messaging/telegram-init-data.js"

/** How long the page's session lives. Short: a decision is answered now, and a stale tab must exchange again. */
export const PAGE_SESSION_TTL_MS = 5 * 60_000

/** The fields this body may carry, and no others. */
const PAGE_FORM_FIELDS: readonly string[] = ["approvalId", "initData", "viewedPayloadHash", "pageKey"]

export interface AppPageAuthDeps {
  /** The app the daemon itself serves the approval page from. Absent: resolved now, from the daemon's own configuration —
   *  never from anything the opener says. Injected by tests. */
  pageAppId?: string
  /**
   * The request as the daemon holds it — the stored record itself, which is also what the page shows. Passed through untouched on
   * success, so a page opened through the tunnel never needs the second, unauthenticated read the tunnel refuses.
   */
  read(approvalId: string): unknown
  /** The receipt the daemon wrote when it posted this card, as it was written. */
  receiptOf(approvalId: string): { botId: string; chatId: string; alias: string; pageKey: string } | undefined
  /** The token of one credential alias today, or undefined when that alias holds none. */
  botTokenOf(alias: string): Promise<string | undefined>
  /** `approvals.humanTelegramIds`. */
  ownerIds: readonly string[]
  /** The setting, read at each exchange: turned off, this door hands out no act and no session. Absent: judged as on. */
  decidesNow?: () => Promise<boolean>
  /** One proof, one request: records the proof as spent on this request, or says it already served. Asked on top of this door's own record. */
  useProof?(initData: string, botId: string, signedPayload: string): Promise<"ok" | "used" | "unavailable">
  /** Injected by tests; a route-wide brake otherwise. Never shared with the link exchange's own limits. */
  attempts?: PageAttempts
  mint?(input: { claims: Record<string, string>; ttlMs: number }): { token: string; exp: number }
  keyPath?: string
  /** The exact reason of a refusal, locally only. */
  log?(line: { reason: string; approvalId?: string; telegramUserId?: string }): void
}

interface PageForm {
  approvalId: string
  initData: string
  /** The value the card's own button carried: which request this page is looking at. */
  pageKey: string
  viewedPayloadHash?: string
}

/** The page form of the body, or undefined when the body is not exactly that. */
export function pageFormOf(body: unknown): PageForm | undefined {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return undefined
  const fields = body as Record<string, unknown>
  // One form, and only one: a link token beside an approval id would make the same request two doors.
  if ("linkToken" in fields) return undefined
  if (Object.keys(fields).some(key => !PAGE_FORM_FIELDS.includes(key))) return undefined
  const { approvalId, initData, pageKey, viewedPayloadHash } = fields
  if (typeof approvalId !== "string" || approvalId.trim() === "") return undefined
  if (typeof initData !== "string" || initData === "") return undefined
  // A proof of identity says who is looking, never which request: without the card's own value, this form is refused.
  if (typeof pageKey !== "string" || !/^[a-f0-9]{8,64}$/.test(pageKey)) return undefined
  if (viewedPayloadHash !== undefined && typeof viewedPayloadHash !== "string") return undefined
  return { approvalId, initData, pageKey, ...(typeof viewedPayloadHash === "string" ? { viewedPayloadHash } : {}) }
}

const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v : undefined)

/** What the exchange needs of a held request, and the record the page will show: one read of the daemon's own store. */
interface HeldRequest {
  approval: { id: string; status: string; payloadHash: string }
  record: Record<string, unknown>
}

function heldOf(raw: unknown): HeldRequest | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const [id, status, payloadHash] = [text(record.id), text(record.status), text(record.payloadHash)]
  return id && status && payloadHash ? { approval: { id, status, payloadHash }, record } : undefined
}

/** The receipt inside the card's own state (the bridge stores it under `receipt`), or undefined when it is not whole. */
export function cardReceiptOf(state: unknown): { botId: string; chatId: string; alias: string; pageKey: string } | undefined {
  const receipt = state !== null && typeof state === "object" ? (state as Record<string, unknown>).receipt : undefined
  if (receipt === null || typeof receipt !== "object") return undefined
  const { botId, chatId, alias, pageKey } = receipt as Record<string, unknown>
  const [bot, chat, name, key] = [text(botId), text(chatId), text(alias), text(pageKey)]
  return bot && chat && name && key ? { botId: bot, chatId: chat, alias: name, pageKey: key } : undefined
}

/** The proofs already exchanged here, by the signature's own bytes, for as long as Telegram's proof stays acceptable. */
const spentProofs = new Map<string, number>()
function spendProof(initData: string): boolean {
  const now = Date.now()
  for (const [key, until] of spentProofs) if (until <= now) spentProofs.delete(key)
  const key = Buffer.from(new URLSearchParams(initData).get("hash") ?? "", "hex").toString("hex")
  if (key === "" || spentProofs.has(key) || spentProofs.size >= 5_000) return false
  // The age bound, plus the clock skew a proof may be ahead by.
  spentProofs.set(key, now + (DEFAULT_INIT_DATA_MAX_AGE_SECONDS + 60) * 1000)
  return true
}

/** Whether this proof already served here. Asked before any allowance: a proof seen twice must not spend its owner's tries. */
const alreadySpent = (initData: string): boolean => (spentProofs.get(Buffer.from(new URLSearchParams(initData).get("hash") ?? "", "hex").toString("hex")) ?? 0) > Date.now()

const oncePerRoute = (): PageAttempts => createPageAttempts()

/** One brake for the whole process, so its allowance is the route's own and not one per request. */
let routeBrake: PageAttempts | undefined

const botIdOf = (token: string): string | undefined => /^(\d{1,20}):/.exec(token)?.[1]

/**
 * Answers the page's exchange. `body` is the parsed request body: the caller dispatched on it, the door is here.
 */
export async function handleAppPageAuth(
  res: ServerResponse,
  body: unknown,
  appId: string,
  deps: AppPageAuthDeps,
): Promise<void> {
  const json = (status: number, payload: unknown): void => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" })
    res.end(JSON.stringify(payload))
  }
  const refuse = (status: number, error: string, message: string, reason: string): void => {
    deps.log?.({ reason })
    json(status, { error, message })
  }
  const unavailable = (reason: string): void => refuse(PAGE_REFUSAL.status, PAGE_REFUSAL.error, PAGE_REFUSAL.message, reason)
  const spent = (reason: string): void => refuse(PAGE_TOO_MANY.status, PAGE_TOO_MANY.error, PAGE_TOO_MANY.message, reason)

  // The approval page's app, as the daemon resolves it: the exchange is for that page and for no other.
  const pageAppId = deps.pageAppId ?? (await currentApprovalPageApp())
  if (pageAppId === "" || appId !== pageAppId) {
    unavailable("another_app")
    return
  }
  if (deps.decidesNow !== undefined && (await deps.decidesNow()) !== true) {
    unavailable("page_decides_off")
    return
  }
  const form = pageFormOf(body)
  if (form === undefined) {
    unavailable("not_the_page_form")
    return
  }
  const held = heldOf(deps.read(form.approvalId))
  const approval = held?.approval
  const receipt = approval === undefined ? undefined : deps.receiptOf(approval.id)
  // The form must name this card's own value: a proof of identity for one request cannot open another.
  if (receipt !== undefined && receipt.pageKey !== form.pageKey) {
    unavailable("another_card")
    return
  }
  if (alreadySpent(form.initData)) {
    unavailable("proof_used")
    return
  }
  // The token of the bot that carried this card, resolved now: an alias whose credential is gone, or names nobody, proves nothing.
  const token = receipt === undefined ? undefined : await deps.botTokenOf(receipt.alias)
  const resolvedBotId = token === undefined ? undefined : botIdOf(token)

  routeBrake ??= oncePerRoute()
  const result = await authorizePageExchange({
    attempts: deps.attempts ?? routeBrake,
    askedApprovalId: form.approvalId,
    approval,
    receipt,
    resolvedBotId,
    // Verified against the card's own bot, and against no other: the signed identity must be the one it vouched for.
    verify: async () => {
      if (token === undefined) return { ok: false }
      const validated = validateTelegramInitData(form.initData, token, { maxAgeSeconds: DEFAULT_INIT_DATA_MAX_AGE_SECONDS })
      if (!validated.ok) {
        deps.log?.({ reason: `init_data: ${validated.error}`, approvalId: form.approvalId })
        return { ok: false }
      }
      return { ok: true, identityId: String(validated.user.id) }
    },
    ownerIds: deps.ownerIds,
    viewedPayloadHash: form.viewedPayloadHash,
  })

  if (!result.ok) {
    if (result.status === PAGE_TOO_MANY.status) spent(result.reason)
    else unavailable(result.reason)
    return
  }

  // One proof, one exchange: this door keeps its own record, and the owner opening's record is asked too.
  const use = !spendProof(form.initData) ? "used" : ((await deps.useProof?.(form.initData, resolvedBotId!, `approval-page:${result.claims.approvalId}`)) ?? "ok")
  if (use !== "ok") {
    unavailable(`proof_${use}`)
    return
  }

  const claims: Record<string, string> = {
    approvalId: result.claims.approvalId,
    telegramUserId: result.claims.identityId,
    viewedPayloadHash: result.claims.viewedPayloadHash,
    ...(receipt === undefined ? {} : { authBot: receipt.alias }),
    [PAGE_ONLY_CLAIM]: PAGE_ONLY_VALUE,
  }
  const minted = deps.mint
    ? deps.mint({ claims, ttlMs: PAGE_SESSION_TTL_MS })
    : mintAppLinkSessionToken({ appId, claims, ttlMs: PAGE_SESSION_TTL_MS, ...(deps.keyPath ? { keyPath: deps.keyPath } : {}) })
  deps.log?.({ reason: "ok", approvalId: result.claims.approvalId, telegramUserId: result.claims.identityId })
  // The act, the hash it belongs to, and the request itself — on success only, never beside a refusal. A page opened through the
  // tunnel shows what came back here: the direct read it used to make is the one the tunnel refuses.
  json(200, { ok: true, token: minted.token, exp: minted.exp, appId, claims, act: { ...result.act, ...(held === undefined ? {} : { record: held.record }) } })
}
