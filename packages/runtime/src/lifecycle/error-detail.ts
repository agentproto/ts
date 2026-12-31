/**
 * Short, redacted error detail shared by every place a turn error is read:
 * the `session:turn-end` event, the turn-retry notice, the derived session
 * outcome, and the message sent to a parent.
 *
 * The detail carries a small closed vocabulary (`kind`) when the message
 * names one, plus the provider's message collapsed to one line, stripped of
 * credentials and query-bearing URLs, and capped. When the adapter reported
 * an error without any message, the message explicitly says the harness gave
 * no reason instead of leaving the reader to guess.
 */
import { maskSecrets } from "../approvals/mask-secrets.js"
import { REDACTED } from "../approvals/masked-preview.js"
import { redactUrls } from "../webhook-egress/delivery.js"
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
  const text =
    redacted.length > SESSION_ERROR_DETAIL_MAX
      ? `${redacted.slice(0, SESSION_ERROR_DETAIL_MAX - 1).trimEnd()}…`
      : redacted
  return { kind, message: text }
}

/** Human-readable form: `kind: message` when the kind is known, else just the
 *  message (so the no-reason fallback reads as plain words). */
export function formatSessionErrorDetail(detail: SessionErrorDetail): string {
  return detail.kind === "unknown" ? detail.message : `${detail.kind}: ${detail.message}`
}
