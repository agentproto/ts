import { isProviderLimitError } from "./end-reason.js"
import type { TurnRetryClass } from "./turn-retry-policy.js"

/** Must equal `NO_OUTPUT_STALL_TURN_ERROR` in `sessions.ts` — duplicated (and
 *  pinned by a test) so this module needs no runtime import of the registry. */
export const NO_OUTPUT_STALL_MARKER = "no output since prompt — provider retrying?"

/** Classes a turn error can fall into. The retryable ones (`TurnRetryClass`)
 *  act only when listed in `turnRetry.on`; `auth` and `other` never do. */
export type TurnErrorClass = TurnRetryClass | "auth" | "usage-limit" | "other"

/** Pull an HTTP status code out of an error string, when it names one in a
 *  recognisable position ("429 status code", "status: 503", "HTTP 502",
 *  `"status":401`, "503 Service Unavailable", or leading the message as
 *  "402: {...}" the way the pi adapter prints it). A bare number elsewhere in
 *  the message ("max_tokens 500") is deliberately NOT read as a status. */
export function extractHttpStatus(message: string): number | undefined {
  const patterns = [
    /^\s*([1-5]\d\d)\s*:/,
    /\b(?:status(?:[ _-]?code)?|http(?:[ _-]?status)?|statuscode)\b["']?\s*[:=]?\s*["']?([1-5]\d\d)\b/i,
    /\b([1-5]\d\d)\s+(?:status\b|unauthorized|forbidden|payment required|too many requests|internal server error|bad gateway|service unavailable|gateway time-?out|overloaded)/i,
    /\b(?:error|code)\s*[:=]?\s*\(?([45]\d\d)\)?(?=[\s:,.)\]]|$)/i,
  ]
  for (const re of patterns) {
    const m = re.exec(message)
    if (m?.[1]) return Number(m[1])
  }
  return undefined
}

/** A key or credential the provider refuses: the account is BROKEN, not spent.
 *  Never retried, never rotated away from in silence (the operator is told). */
const AUTH_RE =
  /\bunauthori[sz]ed\b|\bforbidden\b|\binvalid[ _-]?(?:api[ _-]?key|x-api-key|token|credentials?)\b|\bauthentication (?:failed|error|required)\b|\bpermission[ _-]denied\b/i
/** An empty wallet: the account is fine but has no credit left. Same meaning as
 *  a provider usage cap ("this account is closed until it is topped up or
 *  reset"), so it classifies as `usage-limit`, not `auth`.
 *
 *  Forms seen in the wild: OpenCode Go
 *  `AI_APICallError: Insufficient balance. Top up at https://opencode.ai/console/<org>/billing?credits=1.`
 *  (sessions of 2026-11-14, `providerID=opencode-go`), OpenCode Zen
 *  `402: {"type":"server_error","message":"Upstream request failed: Insufficient account funds"}`,
 *  Anthropic `Your credit balance is too low`, OpenAI `insufficient_quota`,
 *  OpenRouter / Moonshot `Insufficient credits` / `Insufficient wallet balance`. */
const CREDIT_EXHAUSTED_RE =
  /\bpayment required\b|\binsufficient(?:[ _-](?!(?:to|for|of|in|on|at|and|or|the)\b)[a-z]+){0,2}[ _-](?:credits?|balance|quota|funds)\b|\bcredit balance\b|\b(?:out of|no) (?:credits?|funds)(?: left| remaining)?\b|\btop up\b[^.]{0,40}\bcredits?\b/i
const RATE_LIMIT_RE =
  /\brate[ _-]?limit(?:ed|ing)?\b|\btoo many requests\b|\bresource[ _-]exhausted\b|\bthrottl(?:ed|ing)\b/i
const UPSTREAM_5XX_RE =
  /\binternal server error\b|\bbad gateway\b|\bservice unavailable\b|\bgateway time-?out\b|\boverloaded(?:_error)?\b|\bupstream (?:error|connect|request timeout)\b|\bserver_error\b|\bendpoint (?:is )?(?:currently )?unavailable\b/i
/** A provider refusing new work while its serving capacity is full ("the cell
 *  is at capacity; retry shortly", OpenCode Go's `ttft_admission_refused`):
 *  a temporary server-side refusal, retried like a 5xx. */
const CAPACITY_RE = /\bttft_admission_refused\b|\b(?:at|over) capacity\b|\bretry shortly\b/i
/** A network-level failure between the harness and the provider: a one-off
 *  TLS handshake failure, a reset / timed-out / broken socket, a transient DNS
 *  miss. Observed 2026-11-04 on opencode executors (`opencode-go/...`): the
 *  `stream error` stderr line carried `error.error="TypeError: EPROTO: The TLS
 *  handshake failed. Does the server speak TLS on this port?"` and the turn
 *  was dropped as non-transient. Nothing reached the provider, so a retry
 *  with backoff is safe; it is retried like a 5xx. `ENOTFOUND` and
 *  `ECONNREFUSED` are left out on purpose: they usually mean a wrong host or
 *  port, which no backoff fixes. */
const NETWORK_RE =
  /\b(?:EPROTO|ECONNRESET|ECONNABORTED|ETIMEDOUT|EPIPE|EAI_AGAIN|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT)\b|\bTLS handshake (?:failed|timed? ?out)\b|\bsocket hang up\b|\bconnection reset(?: by peer)?\b|\bnetwork socket disconnected\b|\bother side closed\b/i

/**
 * Classify a turn's error text. Order matters: the stall marker is exact;
 * a usage cap and an empty wallet (both `usage-limit`: the account is closed
 * until it resets or is topped up) are checked, then auth (401/403/bad key:
 * the account is broken), all BEFORE rate-limit because some providers report
 * "insufficient quota" with a 429.
 */
export function classifyTurnError(message: string | undefined): TurnErrorClass {
  if (!message) return "other"
  if (message === NO_OUTPUT_STALL_MARKER) return "no-output-stall"
  if (isProviderLimitError(message)) return "usage-limit"
  const status = extractHttpStatus(message)
  // An empty wallet is checked BEFORE auth: a billing refusal can ride a 401,
  // 403 or 429 status, and it is the account being spent, not broken.
  if (status === 402 || CREDIT_EXHAUSTED_RE.test(message)) return "usage-limit"
  if (status === 401 || status === 403 || AUTH_RE.test(message)) return "auth"
  if (status === 429 || RATE_LIMIT_RE.test(message)) return "rate-limit"
  if (
    (status !== undefined && status >= 500 && status <= 599) ||
    UPSTREAM_5XX_RE.test(message) ||
    CAPACITY_RE.test(message) ||
    NETWORK_RE.test(message)
  ) {
    return "upstream-5xx"
  }
  return "other"
}

/** True when the message says the account's wallet is empty (HTTP 402,
 *  "insufficient balance / credits / funds", "payment required"). */
export function isCreditExhaustedMessage(message: string | undefined): boolean {
  if (!message) return false
  return extractHttpStatus(message) === 402 || CREDIT_EXHAUSTED_RE.test(message)
}

/** Provider "retry after" hint in ms, when the message carries one
 *  ("retry after 30s", "Retry-After: 12", "try again in 2 minutes",
 *  "retry shortly (after 8 s)"). */
export function extractRetryAfterMs(message: string | undefined): number | undefined {
  if (!message) return undefined
  const m =
    /\b(?:retry[ -]after|try again in|retry in|retry shortly\s*\(?\s*after)\b["':\s]*(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?)?\b/i.exec(
      message,
    )
  if (!m?.[1]) return undefined
  const n = Number(m[1])
  if (!Number.isFinite(n) || n < 0) return undefined
  const unit = (m[2] ?? "s").toLowerCase()
  if (unit.startsWith("ms") || unit.startsWith("milli")) return Math.round(n)
  if (unit.startsWith("m")) return Math.round(n * 60_000)
  return Math.round(n * 1_000)
}

