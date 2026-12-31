/**
 * Short, redacted error detail shared by every place a turn error is read:
 * the `session:turn-end` event, the turn-retry notice, the derived session
 * outcome, and the message sent to a parent.
 *
 * The detail carries a small closed vocabulary (`kind`) when the message
 * names one (`network` includes transport failures and upstream 5xx/overloaded
 * responses), plus the provider's message collapsed to one line, stripped of
 * credentials and query-bearing URLs, and capped. When the adapter reported
 * an error without any message, the message explicitly says the harness gave
 * no reason instead of leaving the reader to guess.
 */
import { maskSecrets } from "../approvals/mask-secrets.js"
import { REDACTED } from "../approvals/masked-preview.js"
import { redactUrls } from "../webhook-egress/delivery.js"
import type { SessionDescriptor } from "../sessions/types.js"
import { isProviderLimitError } from "./end-reason.js"

export const SESSION_ERROR_DETAIL_KINDS = ["quota", "authentication", "network", "model", "unknown"] as const
export type SessionErrorDetailKind = (typeof SESSION_ERROR_DETAIL_KINDS)[number]

export const SESSION_ERROR_DETAIL_MAX = 240
export const HARNESS_GAVE_NO_REASON = "the harness gave no reason"

export interface SessionErrorDetail {
  kind: SessionErrorDetailKind
  /** One-line, redacted, truncated message — never blank. */
  message: string
}

const STATUS_RE = /\b(?:status(?:[ _-]?code)?|http(?:[ _-]?status)?|statuscode)\b["']?\s*[:=]?\s*["']?([1-5]\d\d)\b|\b([1-5]\d\d)\s+(?:status\b|unauthorized|forbidden|payment required|too many requests|internal server error|bad gateway|service unavailable|gateway time-?out|overloaded)/i

function statusOf(message: string): number | undefined {
  const m = STATUS_RE.exec(message)
  if (m) {
    const n = Number(m[1] ?? m[2])
    return Number.isFinite(n) ? n : undefined
  }
  // A bare leading status code ("401 Unauthorized...", "429 ...") is common
  // in provider error strings and names the class just as well.
  const lead = /^\s*([1-5]\d\d)\b/.exec(message)
  if (!lead) return undefined
  const n = Number(lead[1])
  return Number.isFinite(n) ? n : undefined
}

const MODEL_RE =
  /\bmodel(?:[ _-]?(?:id|name))?(?:[ _-](?:not found|does not exist|is not available|is invalid|unsupported|unknown)|[ _-](?:not|un)known)\b|\b(?:unknown|invalid|unsupported|unrecognized|no such)[ _-]model\b|\bmodel_not_found\b|\bAI_APICallError:\s*Model not found\b/i
const QUOTA_RE =
  /\binsufficient(?:[ _-](?!(?:to|for|of|in|on|at|and|or|the)\b)[a-z]+){0,2}[ _-](?:credits?|balance|quota|funds)\b|\bcredit balance\b|\b(?:out of|no) (?:credits?|funds)(?: left| remaining)?\b|\btop up\b[^.]{0,40}\bcredits?\b|\bpayment required\b|\binsufficient_quota\b|\bquota (?:exceeded|exhausted|limit)\b|\busage limit\b|\brate[ _-]?limit(?:ed|ing)?\b|\btoo many requests\b|\bresource[ _-]exhausted\b|\bthrottl(?:ed|ing)\b|\bempty wallet\b/i
const AUTH_RE =
  /\bunauthori[sz]ed\b|\bforbidden\b|\binvalid[ _-]?(?:api[ _-]?key|x-api-key|token|credentials?)\b|\bauthentication (?:failed|error|required)\b|\bnot authenticated\b|\bmissing[ _-](?:api[ _-]?key|credentials?|token)\b|\bpermission[ _-]denied\b|\blogin required\b/i
const NETWORK_RE =
  /\b(?:EPROTO|ECONNRESET|ECONNABORTED|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND|ENETUNREACH|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT)\b|\bTLS handshake (?:failed|timed? ?out)\b|\bsocket hang up\b|\bconnection reset(?: by peer)?\b|\bnetwork socket disconnected\b|\bother side closed\b|\bfetch failed\b|\bnetwork (?:error|request failed|is unreachable)\b|\b(?:request|connection) timed? ?out\b|\bdns (?:lookup )?failed\b|\binternal server error\b|\bbad gateway\b|\bservice unavailable\b|\bgateway time-?out\b|\boverloaded(?:_error)?\b|\bupstream (?:error|connect|request timeout)\b|\bserver_error\b|\bendpoint (?:is )?(?:currently )?unavailable\b|\bttft_admission_refused\b|\b(?:at|over) capacity\b|\bretry shortly\b/i

function classifyErrorKind(message: string): SessionErrorDetailKind {
  const status = statusOf(message)
  if (isProviderLimitError(message)) return "quota"
  if (status === 402) return "quota"
  if (MODEL_RE.test(message)) return "model"
  if (QUOTA_RE.test(message) || status === 429) return "quota"
  if (status === 401 || status === 403 || AUTH_RE.test(message)) return "authentication"
  if (NETWORK_RE.test(message) || (status !== undefined && status >= 500 && status <= 599)) return "network"
  return "unknown"
}

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim()
}

const AUTHORIZATION_HEADER_RE =
  /\b(?:proxy-)?authorization["']?\s*[:=]\s*["']?(?:(?:bearer|basic|token|digest)\s+)?[^\s"',;]+["']?/gi

/** Redact free error text with the repository's credential, authorization
 *  header and URL rules. */
export function redactErrorText(text: string): string {
  return maskSecrets(redactUrls(text).replace(AUTHORIZATION_HEADER_RE, REDACTED))
}

/** Build the short, redacted error detail for a provider message. A blank or
 *  absent message becomes the explicit "the harness gave no reason" fallback. */
export function buildSessionErrorDetail(message: string | undefined): SessionErrorDetail {
  const raw = typeof message === "string" ? collapse(message) : ""
  if (!raw) return { kind: "unknown", message: HARNESS_GAVE_NO_REASON }
  const kind = classifyErrorKind(raw)
  const redacted = collapse(redactErrorText(raw))
  if (!redacted) return { kind: "unknown", message: HARNESS_GAVE_NO_REASON }
  const points = Array.from(redacted)
  let text = redacted
  if (points.length > SESSION_ERROR_DETAIL_MAX) {
    const kept = points.slice(0, SESSION_ERROR_DETAIL_MAX - 1)
    // Count code points so a surrogate pair is never split, and also stay
    // within the UTF-16 cap regardless of astral characters near the edge.
    while (kept.join("").length > SESSION_ERROR_DETAIL_MAX - 1) kept.pop()
    text = `${kept.join("").trimEnd()}…`
  }
  return { kind, message: text }
}

/** Human-readable form: `kind: message` when the kind is known, else just the
 *  message (so the no-reason fallback reads as plain words). */
export function formatSessionErrorDetail(detail: SessionErrorDetail): string {
  return detail.kind === "unknown" ? detail.message : `${detail.kind}: ${detail.message}`
}

/** Redact an event's `error` field in place (returns the same shape). */
export function redactEventError<T extends { error?: string }>(ev: T): T {
  return ev.error !== undefined ? { ...ev, error: redactErrorText(ev.error) } : ev
}

/** Formatted reason for a turn-end event, or its no-reason fallback. */
export function turnEndErrorText(ev: {
  reason?: string
  error?: string
  errorDetail?: SessionErrorDetail
}): string | undefined {
  if (ev.errorDetail) return formatSessionErrorDetail(ev.errorDetail)
  if (ev.error !== undefined) return formatSessionErrorDetail(buildSessionErrorDetail(ev.error))
  return ev.reason === "error" ? HARNESS_GAVE_NO_REASON : undefined
}

/** Formatted crash digest reason: lastError first, then any turn-error detail,
 *  deduplicated, with the explicit no-reason fallback. */
export function formatCrashDigest(
  entryDetail: string | undefined,
  desc: { lastError?: string; lastTurnErrorDetail?: SessionErrorDetail } | undefined,
): string {
  const lastError = desc?.lastError
    ? formatSessionErrorDetail(buildSessionErrorDetail(desc.lastError))
    : undefined
  const detail = desc?.lastTurnErrorDetail
  const detailText =
    detail && !(lastError && lastError.includes(detail.message))
      ? formatSessionErrorDetail(detail)
      : undefined
  const reasons = [lastError, detailText].filter(Boolean)
  if (reasons.length === 0) reasons.push(HARNESS_GAVE_NO_REASON)
  return [entryDetail, ...reasons].filter(Boolean).join(": ")
}

/** The `[turn-retry] not retrying` notice with the short reason appended once. */
export function formatNotRetryingNotice(skipReason: string, detail?: SessionErrorDetail): string {
  const suffix = detail && !skipReason.includes(detail.message)
    ? ` — ${formatSessionErrorDetail(detail)}`
    : ""
  return redactErrorText(`[turn-retry] not retrying: ${skipReason}${suffix}`)
}

/** Resolve the detail for a turn-end retry trigger, preferring the event's
 *  own detail, then the descriptor's stamped detail, then the raw error. */
export function resolveTurnErrorDetail(
  trigger: { kind?: string; reason?: string; error?: string; errorDetail?: SessionErrorDetail },
  desc?: { lastTurnErrorDetail?: SessionErrorDetail },
): SessionErrorDetail | undefined {
  if (trigger.kind !== "turn-end" || trigger.reason !== "error") return undefined
  return trigger.errorDetail ?? desc?.lastTurnErrorDetail ?? buildSessionErrorDetail(trigger.error)
}

/** Stamp all three turn-error descriptor fields together. */
export function stampTurnError(
  desc: SessionDescriptor,
  message: string | undefined,
  detail?: SessionErrorDetail,
): SessionErrorDetail {
  desc.lastTurnErroredAt = new Date().toISOString()
  const redacted = message !== undefined ? redactErrorText(message) : undefined
  if (redacted !== undefined) desc.lastTurnErrorMessage = redacted
  else delete desc.lastTurnErrorMessage
  const resolved = detail ?? buildSessionErrorDetail(message)
  desc.lastTurnErrorDetail = resolved
  return resolved
}

/** Clear all three turn-error descriptor fields together. */
export function clearTurnError(desc: SessionDescriptor): void {
  delete desc.lastTurnErroredAt
  delete desc.lastTurnErrorMessage
  delete desc.lastTurnErrorDetail
}

/** Record a crash's `lastError` and stamp (provider limit) or clear (ordinary
 *  crash) the turn-error fields so a stale prior-turn detail never wins. */
export function recordCrashLastError(
  desc: SessionDescriptor,
  detail: string,
  providerLimitMessage?: string,
): void {
  desc.lastError = redactErrorText(detail)
  if (providerLimitMessage) stampTurnError(desc, providerLimitMessage)
  else clearTurnError(desc)
}

/** Record a thrown provider error before the exit listener builds the crash
 *  notice. */
export function recordCrashTurnError(desc: SessionDescriptor, message: string): void {
  desc.lastError = redactErrorText(message)
  stampTurnError(desc, message)
}

/** Derive the redacted turn-end fields from the turn's reason and message. */
export function turnEndErrorState(
  reason: string | undefined,
  message: string | undefined,
): { redactedTurnError?: string; turnErrorDetail?: SessionErrorDetail } {
  const redactedTurnError = message !== undefined ? redactErrorText(message) : undefined
  return {
    ...(redactedTurnError !== undefined ? { redactedTurnError } : {}),
    ...(reason === "error" ? { turnErrorDetail: buildSessionErrorDetail(message) } : {}),
  }
}
