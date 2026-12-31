/**
 * Turn retry: re-prompt a LIVE session whose last turn failed for a
 * transient provider reason, opt-in via `agent_start.turnRetry`.
 *
 * The gap it closes (observed on free OpenCode Zen models, 2026-10-11): when
 * a provider answers 429/5xx mid-turn, the session just stops — either the
 * harness ends the turn in-band with an error (`lastTurnErrorMessage` set,
 * session idle), or opencode swallows the 429 into a silent internal retry
 * loop and the stall watchdog only marks it (`markStalled` →
 * `NO_OUTPUT_STALL_TURN_ERROR`). `restartPolicy` does not help: the process
 * is alive, nothing crashed.
 *
 * Shape mirrors `restart-scheduler.ts`: pure halves (`classifyTurnError`,
 * `decideTurnRetry`, `computeTurnRetryDelayMs`) plus an event-driven
 * controller (`createTurnRetryController`) that only talks to the registry
 * through a narrow structural slice. The controller:
 *   - on `session:turn-end` with `reason:"error"` → classify the error and,
 *     when eligible, schedule a continuation prompt after backoff;
 *   - on `session:stalled` whose row carries the no-output marker → schedule
 *     an interrupt + continuation prompt after backoff (the stuck turn is
 *     still running, so `enqueuePrompt({interrupt:true})` cuts it first);
 *   - on a clean `session:turn-end` → reset the retry counter;
 *   - on `session:stall-cleared` / `session:exited` / any newer turn-end →
 *     drop a pending retry; `policy:failed` halts retries for the session.
 *
 * A retry reports `sent` only once its continuation prompt has PASSED
 * admission (`enqueuePrompt` rejects a concurrent prompt, a killed session,
 * a failed resume): a rejected admission rolls the booked attempt back — it
 * costs nothing against `maxRetries` — and emits `cancelled` instead, with the
 * same `[turn-retry]` transcript notice every other transition carries.
 *
 * Rotation (`turnRetry.rotate`): instead of re-prompting the model that was
 * just throttled, the controller first switches the live session to the next
 * fallback target (`registry.setModel` — the `agent_set_model` path), then
 * sends the continuation. A rate-limited / silently-stalled model is recorded
 * in a DAEMON-WIDE cooldown map (the free-tier limit is per model per IP, so
 * it binds every session), and rotation skips cooling models. A free session
 * only ever rotates onto free ids. With no eligible target the retry falls
 * back to today's same-model behaviour and says so in the `[turn-retry]`
 * notice. v1 switches the model on the session's current profile only.
 *
 * Migration (`turnRetry.action: "migrate"`): a matching failure on a SANDBOX
 * session moves the session to a fresh box — a new IP, the same workspace
 * branch, the transcript carried over — via the injected `migrateSession`
 * orchestration (PR 2's `session_migrate`, called in-process, not over MCP),
 * then re-prompts "continue" on the migrated session. A non-sandbox session
 * and a spent `maxMigrations` cap both fall back to a normal retry, with a
 * `[turn-retry]` notice explaining why; a migration that fails leaves the old
 * session untouched and falls back to a normal retry as well — or reports
 * exhaustion and gives up, when the retry budget is already spent too.
 *
 * Usage cap (`usage-limit`, opt-in via `turnRetry.on`): a provider usage cap
 * (OpenCode's free tier is capped per source IP) does not recover with
 * backoff, so there is no same-config retry. The session goes straight to
 * `rotate`, then `fallback`; with `action: "migrate"` on a sandbox session it
 * first moves to a fresh box (a new IP is the fix for a per-IP cap). On a
 * sandbox session `rotate` and the model overlay of `fallback` both use the
 * restart transition (the box has no live model switch). With none of those
 * available it gives up, exactly as a session that never opted in. An opted-in
 * usage cap is held to the same tool-call gate as every other class: a turn
 * that already made a side-effecting call is not continued unless
 * `retryAfterToolCalls`. Without the opt-in a usage cap still walks the
 * `fallback` chain, as before.
 * The capped model is recorded in the same daemon-wide cooldown map a
 * rate-limited one is.
 *
 * NEVER retries: an interrupted turn (user Stop, `interrupt:true` prompt), a
 * killed / exited / errored session (kill, `maxCostUsd` cost-cap kill — the
 * process-death path belongs to `restartPolicy`), a session with a failed
 * governance policy (the windowed `costBudget` trips one), an auth error
 * (401/403, a bad key: the account is broken, not spent), a provider usage cap
 * or empty wallet (402, "insufficient balance": both `usage-limit`) unless `usage-limit` is opted
 * into (and then never on the same config), or a turn that already made a
 * tool call outside the read-only allowlist (unless `retryAfterToolCalls`).
 *
 * Pending retries are in-memory timers: a daemon restart drops them (and the
 * controller clears any stale `nextTurnRetryAt` at startup). A turn cut by a
 * daemon restart is the continue-interrupted path's job, not this one's.
 */

import type { AuthProfile } from "@agentproto/auth"
import type { SessionDescriptor } from "../sessions/types.js"
import type {
  SessionEventBus,
  SessionFallbackConfig,
  SessionFallbackEvent,
  SessionTurnRetryEvent,
} from "../sessions/event-bus.js"
import type { MigrateSandboxSessionResult } from "./migrate.js"
import { isProviderLimitError } from "./end-reason.js"
import {
  buildSessionErrorDetail,
  formatSessionErrorDetail,
  redactErrorText,
  type SessionErrorDetail,
} from "./error-detail.js"
import { createModelCooldowns, type ModelCooldowns } from "../model-cooldowns.js"
import {
  createAccountHealthStore,
  isPerAddressCapMessage,
  parseExhaustionUntil,
  type AccountHealthStore,
} from "../accounts/health.js"
import { egressHealthLedger, isEgressHealthErrorClass, type EgressHealthLedger } from "../egress-health.js"
import { getModelListSource } from "../model-list-store.js"
import { isReadOnlyToolName } from "../tools/read-only-tool-call.js"
import { checkModelPolicy } from "../model-policy.js"
import {
  isSlotRef,
  loadAccountSlots,
  resolveProfileRef,
  slotMembers,
  slotRef,
  type AccountSlots,
  type ResolvedProfileRef,
} from "../accounts/slots.js"
import {
  TURN_ROTATE_DEFAULTS,
  type TurnRetryClass,
  type TurnRetryFallbackOverlay,
  type TurnRetryPolicy,
  type TurnRetryRotateTarget,
} from "./turn-retry-policy.js"

/** Must equal `NO_OUTPUT_STALL_TURN_ERROR` in `sessions.ts` — duplicated (and
 *  pinned by a test) so this module needs no runtime import of the registry. */
export const NO_OUTPUT_STALL_MARKER = "no output since prompt — provider retrying?"

/** Transcript provenance of the continuation prompt. */
export const TURN_RETRY_PROMPT_SOURCE = "daemon:turn-retry"

/** Classes a turn error can fall into. The retryable ones (`TurnRetryClass`)
 *  act only when listed in `turnRetry.on`; `auth` and `other` never do. */
export type TurnErrorClass = TurnRetryClass | "auth" | "usage-limit" | "other"

const MAX_ERROR_ECHO = 300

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

/** Backoff for the `attempt`-th retry (0-indexed), raised to the provider's
 *  retry-after hint when one is given, and capped at `maxDelayMs`. */
export function computeTurnRetryDelayMs(
  policy: TurnRetryPolicy,
  attempt: number,
  retryAfterMs?: number,
): number {
  const backoff = policy.baseDelayMs * policy.factor ** attempt
  return Math.min(Math.max(backoff, retryAfterMs ?? 0), policy.maxDelayMs)
}

/** Which recorded tool calls count as read-only for the side-effect gate:
 *  bare harness read tools and shell command lines made only of read-only
 *  programs. See `read-only-tool-call.ts`. */
export { isReadOnlyShellCommand, isReadOnlyToolName } from "../tools/read-only-tool-call.js"

/** What happened at the end of (or during) the failed turn. */
export type TurnRetryTrigger =
  | {
      kind: "turn-end"
      reason?: string
      error?: string
      /** Short, redacted error detail carried by the turn-end event. */
      errorDetail?: SessionErrorDetail
      interrupted?: boolean
      toolCalls?: readonly string[]
    }
  | { kind: "stall" }

export type TurnRetryDecision =
  | { action: "ignore" }
  | {
      action: "skip"
      errorClass: TurnErrorClass
      skipReason: string
      error?: string
      /** The turn already made a possibly side-effecting tool call and
       *  `retryAfterToolCalls` is off: nothing may continue it, not even the
       *  AIP-46 fallback walk a skipped usage cap or auth failure takes. */
      toolCallsBlocked?: true
    }
  | { action: "exhausted"; errorClass: TurnErrorClass; attempts: number; error?: string }
  | { action: "retry"; errorClass: TurnRetryClass; attempt: number; delayMs: number; error?: string }
  /** A failure that no same-config retry can fix (`usage-limit`): skip the
   *  backoff and move straight to migrate / rotate / fallback. */
  | { action: "divert"; errorClass: TurnRetryClass; attempt: number; error?: string }

function echo(message: string | undefined): string | undefined {
  if (!message) return undefined
  return message.length > MAX_ERROR_ECHO ? `${message.slice(0, MAX_ERROR_ECHO)}…` : message
}

/**
 * Pure retry decision for one trigger on one row. `ignore` = not a failure
 * this module reacts to at all (no event); `skip` = a failure deliberately
 * not retried (one `skipped` event); `exhausted` = retry budget spent.
 */
export function decideTurnRetry(
  desc: SessionDescriptor,
  trigger: TurnRetryTrigger,
  opts: { halted?: boolean } = {},
): TurnRetryDecision {
  const policy = desc.turnRetry
  if (!policy || desc.kind !== "agent-cli") return { action: "ignore" }

  let message: string | undefined
  if (trigger.kind === "stall") {
    // Only the no-output stall is a provider-retry symptom; a stall after
    // real output is a slow tool/turn, not ours to cut.
    if (desc.lastTurnErrorMessage !== NO_OUTPUT_STALL_MARKER) return { action: "ignore" }
    message = NO_OUTPUT_STALL_MARKER
  } else {
    if (trigger.reason !== "error") return { action: "ignore" }
    message = trigger.error ?? desc.lastTurnErrorMessage
  }
  const errorClass = classifyTurnError(message)
  const error = echo(message)
  const skip = (skipReason: string): TurnRetryDecision => ({ action: "skip", errorClass, skipReason, error })

  if (desc.status !== "running") return skip(desc.lastError?.trim() ? `session ${desc.status}: ${echo(desc.lastError!.trim())}` : `session ${desc.status}`)
  if (trigger.kind === "turn-end" && trigger.interrupted) return skip("turn was interrupted")
  if (opts.halted) return skip("a governance policy failed for this session")
  if (errorClass === "auth") return skip("auth error (rejected key or credential), retrying cannot fix it")
  if (errorClass === "usage-limit" && !policy.on.includes("usage-limit")) {
    return skip("provider usage cap, resets on its own schedule")
  }
  if (errorClass === "other") return skip("not a transient provider error")
  if (!policy.on.includes(errorClass)) return skip(`class "${errorClass}" not in turnRetry.on`)
  // Every opted-in class is gated, a usage cap included: a rotate or fallback
  // continuation re-sends "continue" on a session whose last turn may already
  // have written or executed something.
  if (trigger.kind === "turn-end" && !policy.retryAfterToolCalls) {
    const unsafe = (trigger.toolCalls ?? []).filter(n => !isReadOnlyToolName(n))
    if (unsafe.length > 0) {
      return {
        action: "skip",
        errorClass,
        skipReason:
          `turn already made ${unsafe.length} possibly side-effecting tool call(s) ` +
          `(${unsafe.slice(0, 3).map(n => n || "unnamed").join(", ")}) — set retryAfterToolCalls to allow`,
        error,
        toolCallsBlocked: true,
      }
    }
  }
  const attempts = desc.turnRetryAttempts ?? 0
  if (attempts >= policy.maxRetries) return { action: "exhausted", errorClass, attempts, error }
  if (errorClass === "usage-limit") return { action: "divert", errorClass, attempt: attempts + 1, error }
  // A 503 / capacity refusal can name its delay too ("retry shortly (after 8 s)").
  const retryAfterMs =
    errorClass === "rate-limit" || errorClass === "upstream-5xx" ? extractRetryAfterMs(message) : undefined
  return {
    action: "retry",
    errorClass,
    attempt: attempts + 1,
    delayMs: computeTurnRetryDelayMs(policy, attempts, retryAfterMs),
    error,
  }
}

/** The continuation prompt sent to the session. */
export function buildContinuationPrompt(error: string | undefined): string {
  return `Continue where you stopped; the previous turn failed with: ${error ?? "an unknown provider error"}`
}

/** The `[warning] empty turn` line the registry writes when a turn produced
 *  no assistant text and no tool call. The model-id hint only fits a turn
 *  that ended with no error: when the provider failed the turn, the line
 *  names that error instead (and says so when it is a transient one). */
export function emptyTurnWarningLine(opts: { costUsd?: number; errorMessage?: string }): string {
  const cost = opts.costUsd !== undefined ? `$${opts.costUsd}` : "unknown"
  let cause: string
  if (opts.errorMessage === undefined) {
    cause =
      `Likely an invalid model id or a provider that returned nothing; ` +
      `verify the model slug (agentproto models <adapter>).`
  } else {
    const errorClass = classifyTurnError(opts.errorMessage)
    const transient = errorClass === "rate-limit" || errorClass === "upstream-5xx" || errorClass === "no-output-stall"
    cause = transient
      ? `The provider refused the turn with a transient error (${errorClass}): ${echo(opts.errorMessage)}`
      : `The provider failed the turn: ${echo(opts.errorMessage)}`
  }
  return `\x1b[33m[warning] empty turn — no assistant output, no tool call, cost ${cost}. ${cause}\x1b[0m`
}

/** The `[turn-retry]` give-up notice, shared by every path that stops for
 *  good. `migrations` is passed when the `migrate` action was in play — the
 *  plain `exhausted` decision (retry budget spent, no migration involved)
 *  leaves it out, so its wording is unchanged. */
export function turnRetryGaveUpNotice(opts: {
  attempts: number
  errorClass: string
  migrations?: number
}): string {
  const migrations =
    opts.migrations === undefined ? "" : ` and ${opts.migrations} migration${opts.migrations === 1 ? "" : "s"}`
  return (
    `[turn-retry] gave up after ${opts.attempts} consecutive retries${migrations}` +
    ` (${opts.errorClass}) — leaving the session idle`
  )
}

/** Does this row run in a sandbox box (rather than as a local subprocess)?
 *  A `device:` box also says `remote`, but the deep pre-flight (work branch,
 *  workspace remote, checkpoint) is `assessMigration`'s job — this is only
 *  the "CAN it be a box migration at all" gate, matching the class of
 *  session `turnRetry.action: "migrate"` is written for. */
export function isSandboxSession(desc: Pick<SessionDescriptor, "kind" | "remote">): boolean {
  return desc.kind === "agent-cli" && desc.remote === true
}

/** The parts of a `turnRetry` rule that steer the action decision. */
export type TurnRetryActionRule = Pick<TurnRetryPolicy, "action" | "maxRetries" | "maxMigrations">

/** What a retry-eligible failure becomes once the action is applied. */
export type TurnRetryActionDecision =
  /** Re-prompt the same live session after backoff (the default action, or a
   *  migrate-action fallback — `note` then explains the downgrade). */
  | { action: "retry"; errorClass: TurnRetryClass; attempt: number; delayMs: number; error?: string; note?: string }
  /** Move the sandbox session to a fresh box and re-prompt it there. */
  | { action: "migrate"; errorClass: TurnRetryClass; attempt: number; error?: string }
  /** Stop: no migration left AND no retry budget left. */
  | { action: "give-up"; errorClass: TurnRetryClass; attempts: number; migrations: number; error?: string }

/**
 * Pure decision for a retry-ELIGIBLE failure (one `decideTurnRetry` already
 * returned `retry` — every never-retry rule lives there) once the policy's
 * `action` is applied:
 *
 *  - `action: "retry"` (the default) passes `base` through unchanged — an
 *    existing policy behaves exactly as before;
 *  - `action: "migrate"` on a SANDBOX session under the `maxMigrations` cap
 *    migrates (`attempt` is the 1-based migration number);
 *  - `action: "migrate"` on a non-sandbox session, or once the cap is spent,
 *    falls back to the normal retry/give-up path — `retry` while
 *    `counters.attempts` is inside `maxRetries` (with a `note` the wiring
 *    stamps into the transcript), `give-up` once it is spent.
 */
export function decideTurnRetryAction(
  base: Extract<TurnRetryDecision, { action: "retry" }>,
  rule: TurnRetryActionRule,
  sessionKind: Pick<SessionDescriptor, "kind" | "remote">,
  counters: { attempts: number; migrations: number },
): TurnRetryActionDecision {
  if (rule.action !== "migrate") return base
  if (!isSandboxSession(sessionKind)) {
    return {
      ...base,
      note:
        'turnRetry action "migrate" needs a sandbox session — this session runs on the host, ' +
        "so it is retried where it is",
    }
  }
  if (counters.migrations >= rule.maxMigrations) {
    if (counters.attempts >= rule.maxRetries) {
      return {
        action: "give-up",
        errorClass: base.errorClass,
        attempts: counters.attempts,
        migrations: counters.migrations,
        error: base.error,
      }
    }
    return {
      ...base,
      note:
        `migration cap reached (${counters.migrations}/${rule.maxMigrations}) — ` +
        "retrying on the current box",
    }
  }
  return { action: "migrate", errorClass: base.errorClass, attempt: counters.migrations + 1, error: base.error }
}

/** Turn-end reasons that are NOT a clean completion — they never reset the
 *  retry counter (our own stall interrupt ends a turn as `cancelled`/
 *  `aborted`, and must not wipe the count it is incrementing). */
export const NON_CLEAN_REASONS = new Set(["error", "aborted", "cancelled", "watchdog-timeout"])

/** Registry slice the controller needs — structural, so tests can stub it. */
export interface TurnRetryRegistry {
  get(id: string): SessionDescriptor | undefined
  list(opts?: { includeArchived?: boolean }): readonly SessionDescriptor[]
  enqueuePrompt(
    id: string,
    message: unknown,
    opts?: { interrupt?: boolean; source?: string; origin?: string },
  ): Promise<unknown>
  recordNotice(id: string, text: string): boolean
  patchTurnRetry(
    id: string,
    patch: {
      turnRetryAttempts?: number | null
      turnMigrations?: number | null
      lastTurnRetryAt?: string | null
      nextTurnRetryAt?: string | null
      fallbackStep?: number | null
      fallbackBase?: SessionDescriptor["fallbackBase"] | null
    },
  ): boolean
  /** Live model switch (`agent_set_model`). Absent ⇒ rotation is unavailable. */
  setModel?(id: string, modelId: string): Promise<{ applied: boolean; reason?: string }>
  /** Cut the in-flight turn before a switch on a stalled session. */
  interruptSession?(id: string): Promise<unknown>
}

/** Config axes a fallback overlay resolves to, merged over the base config. */
export interface TurnRetryFallbackEffective extends SessionFallbackConfig {
  routeGateway?: string
}

/** Apply a restart transition for a fallback step. The returned descriptor is
 *  the restarted session, which carries a NEW session id. */
export type FallbackRestartFn = (
  prev: SessionDescriptor,
  overrides: { model?: string; access?: { profileRef: string } },
) => Promise<SessionDescriptor>

/** Apply a cross-harness handoff for a fallback step (new session id). */
export type FallbackHandoffFn = (
  prev: SessionDescriptor,
  opts: { harness: string; model?: string; access?: { profileRef: string } },
) => Promise<SessionDescriptor>

/** Async eligibility verdict for a rotation target: `undefined` = eligible,
 *  otherwise a short reason it is not. Runs the same checks a spawn would
 *  (adapter/route match, the profile's model allow-list). */
export type RotationTargetCheck = (
  desc: SessionDescriptor,
  target: TurnRetryRotateTarget,
) => Promise<string | undefined>

/** Pure part of rotation eligibility: same model, daemon-wide cooldown, the
 *  session's model policy, and the v1 same-profile limit. `undefined` = passes. */
export function rotationTargetRejection(
  desc: SessionDescriptor,
  target: TurnRetryRotateTarget,
  cooldowns: ModelCooldowns,
  now: number,
): string | undefined {
  if (target.model === desc.model) return "already the current model"
  const until = cooldowns.until(target.model)
  if (until !== undefined) return `cooling down for ${Math.max(1, Math.round((until - now) / 1000))}s more`
  const verdict = checkModelPolicy(target.model, desc.modelPolicy, getModelListSource())
  if (!verdict.ok) return `policy: ${verdict.reason}`
  const current = desc.accessProfile?.profileRef
  if (target.profileRef !== undefined && target.profileRef !== current) {
    return `needs profile "${target.profileRef}" (session runs ${current ? `"${current}"` : "the host default"}) — profile switching is not supported live`
  }
  return undefined
}

interface PendingRetry {
  /** Set once the retry/migration timer is armed; a fallback step that runs
   *  immediately never owns a timer. */
  timer?: ReturnType<typeof setTimeout>
  kind: "turn-end" | "stall"
  errorClass: TurnErrorClass
  attempt: number
  error?: string
  /** turn-end guard: the row must still be idle at the same turn count. */
  turnsCompleted?: number
  /** stall guard: the row must still carry this very stall. */
  stalledSinceMs?: number
  /** `migrate` (box migration, `turnRetry.action`) instead of an in-place
   *  retry. `attempt` then counts migrations, booked against
   *  `turnMigrations` rather than `turnRetryAttempts`. */
  mode?: "retry" | "migrate"
  /** The implicit slot step already ran for this failure (it is tried once,
   *  before rotation and before the `fallback` list). */
  slotStepTried?: boolean
}

export interface TurnRetryController {
  dispose(): void
  /** Ids with a scheduled-but-unsent retry (for tests/diagnostics). */
  pendingIds(): string[]
}

/** Move a sandbox session onto a fresh box — the in-process arm of PR 2's
 *  `session_migrate` orchestration (`migrateSandboxSession`), injected here
 *  so the controller keeps only a narrow structural dependency. Throws on a
 *  session that cannot be migrated (the old session is then left untouched). */
export type MigrateSessionFn = (prev: SessionDescriptor) => Promise<MigrateSandboxSessionResult>

export function createTurnRetryController(opts: {
  registry: TurnRetryRegistry
  sessionEvents: SessionEventBus
  now?: () => number
  /** Daemon-wide model cooldowns. Defaults to a private map (tests/standalone). */
  cooldowns?: ModelCooldowns
  /** Per-egress-IP model cooldowns. A rate/usage limit on a box session whose
   *  descriptor knows its egress address cools that address down here too.
   *  Defaults to the daemon-wide on-disk ledger. */
  egressHealth?: EgressHealthLedger
  /** Persistent per-account circuit breaker. A turn classified `usage-limit` on
   *  a session's billing profile closes that profile until the provider's own
   *  reset (or a strike backoff); a clean turn on it reopens it. Defaults to
   *  `~/.agentproto/account-health.json`. */
  accountHealth?: AccountHealthStore
  /** Extra async eligibility gate for rotation targets (adapter/route + profile allow-list). */
  checkRotationTarget?: RotationTargetCheck
  /** Box-migration orchestration for `turnRetry.action: "migrate"`. Absent ⇒ a
   *  migration decision falls back to a normal retry with a notice. */
  migrateSession?: MigrateSessionFn
  /** Restart a session on a new access/model overlay (`session_restart`). */
  restartSession?: FallbackRestartFn
  /** Move a session to another harness (`session_continue_fresh`). */
  handoffSession?: FallbackHandoffFn
  /** Profile lookup for fallback eligibility (missing/disabled = skip). */
  getAuthProfile?: (id: string) => Promise<Pick<AuthProfile, "disabled" | "models"> | undefined>
  /** Harness installed check for fallback eligibility. */
  isHarnessInstalled?: (harness: string) => Promise<boolean>
  /** Extra async fallback eligibility (route/adapter/profile allow-list). */
  checkFallbackTarget?: (
    desc: SessionDescriptor,
    target: TurnRetryFallbackEffective,
  ) => Promise<string | undefined>
  /** Account slot resolution for a `slot:<name>` fallback access, run at
   *  fallback time (never at spawn) so a swap made while the session lived is
   *  honoured. Defaults to {@link resolveProfileRef} over config.json. */
  resolveProfileRef?: (ref: string, deps?: { model?: string }) => Promise<ResolvedProfileRef>
  /** Slot map source, to tell an account slot (several accounts) from a
   *  single-account slot. Defaults to config.json's `accountSlots`. */
  loadAccountSlots?: () => Promise<AccountSlots>
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearTimer?: (t: ReturnType<typeof setTimeout>) => void
  log?: (line: string) => void
}): TurnRetryController {
  const { registry, sessionEvents } = opts
  const now = opts.now ?? Date.now
  const cooldowns = opts.cooldowns ?? createModelCooldowns(now)
  const egressHealth = opts.egressHealth ?? egressHealthLedger
  const accountHealth = opts.accountHealth ?? createAccountHealthStore()
  const setTimer =
    opts.setTimer ??
    ((fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms)
      t.unref?.()
      return t
    })
  const clearTimer = opts.clearTimer ?? ((t: ReturnType<typeof setTimeout>) => clearTimeout(t))
  const log = opts.log ?? ((line: string) => console.warn(line))
  const pending = new Map<string, PendingRetry>()
  const halted = new Set<string>()
  /** In-flight health writes by session, so a step that reads the health file
   *  right after a failure (the slot advance) sees the mark. */
  const healthWrites = new Map<string, Promise<void>>()

  // A pending retry never survives a daemon restart — drop stale landing
  // times so no row advertises a retry nobody will send.
  for (const d of registry.list({ includeArchived: true })) {
    if (d.nextTurnRetryAt !== undefined) registry.patchTurnRetry(d.id, { nextTurnRetryAt: null })
  }

  const emit = (
    desc: SessionDescriptor,
    ev: Omit<
      SessionTurnRetryEvent,
      "type" | "sessionId" | "label" | "ts" | "maxRetries" | "maxMigrations"
    >,
  ): void => {
    const safeEv = ev.error !== undefined ? { ...ev, error: redactErrorText(ev.error) } : ev
    sessionEvents.emit({
      type: "session:turn-retry",
      sessionId: desc.id,
      maxRetries: desc.turnRetry?.maxRetries ?? 0,
      maxMigrations: desc.turnRetry?.maxMigrations ?? 0,
      ...safeEv,
      ...(desc.label ? { label: desc.label } : {}),
      ts: new Date(now()).toISOString(),
    })
  }

  const cancel = (id: string, why: string): void => {
    const p = pending.get(id)
    if (!p) return
    if (p.timer !== undefined) clearTimer(p.timer)
    pending.delete(id)
    registry.patchTurnRetry(id, { nextTurnRetryAt: null })
    const desc = registry.get(id)
    if (desc) {
      emit(desc, { phase: "cancelled", errorClass: p.errorClass, attempt: p.attempt, skipReason: why })
      registry.recordNotice(
        id,
        p.mode === "migrate"
          ? `[turn-retry] cancelled migration ${p.attempt}: ${why}`
          : `[turn-retry] cancelled retry ${p.attempt}: ${why}`,
      )
    }
  }

  /** Switch the session to the first eligible `turnRetry.rotate` target, if
   *  the policy rotates for this class. Resolves an object when the model was
   *  switched (`restarted` is set when that took a restart, which mints a NEW
   *  session: the continuation belongs to it), false otherwise. Never throws:
   *  any failure to rotate leaves the model unchanged and the caller proceeds
   *  on the same model (a usage-limit caller moves on to the fallback chain
   *  instead). */
  const rotateIfConfigured = async (
    desc: SessionDescriptor,
    p: PendingRetry,
    rotateOpts: { allowRestart?: boolean } = {},
  ): Promise<false | { restarted?: SessionDescriptor }> => {
    const policy = desc.turnRetry
    if (!policy?.rotate?.length) return false
    if (!(policy.rotateOn ?? TURN_ROTATE_DEFAULTS.rotateOn).includes(p.errorClass as TurnRetryClass)) {
      return false
    }
    const id = desc.id
    const from = desc.model
    const same = (why: string): false => {
      registry.recordNotice(
        id,
        `[turn-retry] no rotation target available (${why}), ` +
          (p.errorClass === "usage-limit"
            ? "trying the fallback chain"
            : `retrying ${from ?? "the same model"} after backoff`),
      )
      return false
    }
    if (!registry.setModel) return same("this registry cannot switch models")
    const rejected: string[] = []
    let interrupted = false
    for (const target of policy.rotate) {
      let restarted: SessionDescriptor | undefined
      const why =
        rotationTargetRejection(desc, target, cooldowns, now()) ?? (await opts.checkRotationTarget?.(desc, target))
      if (why) {
        rejected.push(`${target.model}: ${why}`)
        continue
      }
      try {
        // A stalled turn is still running — cut it before changing the model.
        if (p.kind === "stall" && !interrupted) {
          interrupted = true
          await registry.interruptSession?.(id)
        }
        const res = await registry.setModel(id, target.model)
        if (!res.applied) {
          // Only a diverted usage cap has no better move than a restart: a
          // rate limit rotates live or retries the same model after backoff.
          const restartable =
            rotateOpts.allowRestart === true &&
            opts.restartSession !== undefined &&
            (res.reason === "requires-restart" || (res.reason === "not-supported" && isSandboxSession(desc)))
          if (!restartable) {
            rejected.push(`${target.model}: switch not applied${res.reason ? ` (${res.reason})` : ""}`)
            continue
          }
          // A sandbox proxy has no live model switch: re-attach the box and
          // re-spawn the adapter on the new model, as a new session.
          restarted = await opts.restartSession!(desc, { model: target.model })
        }
      } catch (err) {
        rejected.push(`${target.model}: ${err instanceof Error ? err.message : String(err)}`)
        continue
      }
      emit(registry.get(id) ?? desc, {
        phase: "rotated",
        errorClass: p.errorClass,
        attempt: p.attempt,
        ...(from ? { fromModel: from } : {}),
        toModel: target.model,
        ...(p.error ? { error: p.error } : {}),
      })
      registry.recordNotice(
        id,
        `[turn-retry] rotating model ${from ?? "?"} → ${target.model} (${p.errorClass})` +
          (restarted && restarted.id !== id ? `; continuing as session ${restarted.id}` : "") +
          (rejected.length ? `; skipped ${rejected.join("; ")}` : ""),
      )
      return restarted ? { restarted } : {}
    }
    return same(rejected.join("; ") || "none listed")
  }

  /** The session's config. `keepSlot` keeps a slot-started session's access
   *  as its `slot:<name>` ref (the BASE a fallback overlays, resolved late);
   *  without it the access is the real profile the session bills now. */
  const configOf = (desc: SessionDescriptor, keepSlot = false): TurnRetryFallbackEffective => ({
    ...(desc.model !== undefined ? { model: desc.model } : {}),
    ...((desc.harness ?? desc.adapterSlug) !== undefined
      ? { harness: desc.harness ?? desc.adapterSlug }
      : {}),
    ...(keepSlot && desc.accessSlot !== undefined && desc.accessProfile?.profileRef !== undefined
      ? { accessProfileRef: slotRef(desc.accessSlot) }
      : desc.accessProfile?.profileRef !== undefined
        ? { accessProfileRef: desc.accessProfile.profileRef }
        : {}),
    ...(desc.route?.gateway !== undefined ? { routeGateway: desc.route.gateway } : {}),
  })

  // `fallbackBase` freezes the starting config, slot refs included: the slot
  // is resolved when the fallback fires (see `walkFallback`), not here.
  const baseConfigOf = (desc: SessionDescriptor): TurnRetryFallbackEffective =>
    desc.fallbackBase ? { ...desc.fallbackBase } : configOf(desc, true)

  const resolveSlot =
    opts.resolveProfileRef ??
    ((ref: string, deps?: { model?: string }) =>
      resolveProfileRef(ref, {
        accountHealth,
        ...(opts.getAuthProfile ? { getAuthProfile: opts.getAuthProfile } : {}),
        ...(opts.loadAccountSlots ? { loadAccountSlots: opts.loadAccountSlots } : {}),
        ...(deps?.model !== undefined ? { model: deps.model } : {}),
      }))

  /** Merge an overlay over the BASE config (never over the previous step). */
  const mergeOverlay = (
    base: TurnRetryFallbackEffective,
    overlay: TurnRetryFallbackOverlay,
  ): TurnRetryFallbackEffective => ({
    ...(overlay.model !== undefined
      ? { model: overlay.model }
      : base.model !== undefined
        ? { model: base.model }
        : {}),
    ...(overlay.harness !== undefined
      ? { harness: overlay.harness }
      : base.harness !== undefined
        ? { harness: base.harness }
        : {}),
    ...(overlay.access !== undefined
      ? { accessProfileRef: overlay.access.profileRef }
      : base.accessProfileRef !== undefined
        ? { accessProfileRef: base.accessProfileRef }
        : {}),
    ...(base.routeGateway !== undefined ? { routeGateway: base.routeGateway } : {}),
  })

  const fallbackRejection = async (
    desc: SessionDescriptor,
    target: TurnRetryFallbackEffective,
  ): Promise<string | undefined> => {
    try {
      const currentHarness = desc.harness ?? desc.adapterSlug
      if (target.harness !== undefined && target.harness !== currentHarness) {
        const installed = await opts.isHarnessInstalled?.(target.harness)
        if (installed === false) return `harness "${target.harness}" is not installed`
      }
      if (target.accessProfileRef !== undefined && opts.getAuthProfile) {
        const profile = await opts.getAuthProfile(target.accessProfileRef)
        if (!profile) return `profile "${target.accessProfileRef}" is missing`
        if (profile.disabled) return `profile "${target.accessProfileRef}" is disabled`
      }
      if (target.model !== undefined) {
        const until = cooldowns.until(target.model)
        if (target.model !== desc.model && until !== undefined) {
          return `model "${target.model}" is cooling down for ${Math.max(1, Math.round((until - now()) / 1000))}s more`
        }
        const verdict = checkModelPolicy(target.model, desc.modelPolicy, getModelListSource())
        if (!verdict.ok) return `policy: ${verdict.reason}`
      }
      if (!opts.checkFallbackTarget) return undefined
      const checked: SessionDescriptor = {
        ...desc,
        ...(target.model !== undefined ? { model: target.model } : {}),
        ...(target.harness !== undefined ? { adapterSlug: target.harness } : {}),
        ...(target.accessProfileRef !== undefined
          ? {
              accessProfile: desc.accessProfile
                ? { ...desc.accessProfile, profileRef: target.accessProfileRef }
                : ({ profileRef: target.accessProfileRef } as SessionDescriptor["accessProfile"]),
            }
          : {}),
      }
      return await opts.checkFallbackTarget(checked, target)
    } catch (err) {
      return err instanceof Error ? err.message : String(err)
    }
  }

  const sendFallbackPrompt = (targetId: string, p: PendingRetry): void => {
    registry
      .enqueuePrompt(targetId, buildContinuationPrompt(p.error), {
        source: TURN_RETRY_PROMPT_SOURCE,
        origin: "daemon",
        ...(p.kind === "stall" ? { interrupt: true } : {}),
      })
      .catch(err => {
        const msg = err instanceof Error ? err.message : String(err)
        log(`[turn-retry] ${targetId}: fallback continuation prompt rejected: ${msg}`)
        registry.recordNotice(targetId, `[turn-retry] fallback continuation prompt rejected: ${msg}`)
      })
  }

  const applyingFallback = new Set<string>()

  /** Run only the implicit slot step, under the same single-flight guard as the
   *  fallback walk (a duplicate trigger is ignored, not doubled). */
  const applyingSlotStepOnly = async (desc: SessionDescriptor, p: PendingRetry): Promise<boolean> => {
    if (applyingFallback.has(desc.id) || !(await canAdvanceSlot(desc, p))) return false
    applyingFallback.add(desc.id)
    try {
      return await advanceSlot(desc, p)
    } finally {
      applyingFallback.delete(desc.id)
    }
  }

  /** Single-flight entry point: one fallback walk per session at a time. A
   *  duplicate trigger while a step is in flight is ignored with a notice. */
  /** The session sits on an account slot (a slot listing several accounts,
   *  one of them the account it bills) and failed on an account cap: the next
   *  account of the same slot, same model, is a move that needs no preset
   *  line. A single-account slot is not a multi-account slot (its re-pointing is the
   *  `fallback` list's job, as before). Never for `auth` (a broken account is
   *  an alert, not a silent swap). */
  const canAdvanceSlot = async (desc: SessionDescriptor, p: PendingRetry): Promise<boolean> => {
    if (
      p.errorClass !== "usage-limit" ||
      desc.accessSlot === undefined ||
      desc.accessProfile?.profileRef === undefined ||
      opts.restartSession === undefined
    ) {
      return false
    }
    try {
      const slots = await (opts.loadAccountSlots ?? (() => loadAccountSlots()))()
      const target = slots[desc.accessSlot]
      return target !== undefined && slotMembers(target).length > 1
    } catch {
      return false
    }
  }

  /**
   * Implicit step BEFORE `turnRetry.fallback`: the account the session bills is
   * now `exhausted` (the health write of the failing turn), so re-resolve its
   * slot for the same model and restart, with context, on the next account.
   * Returns true when the session moved (continuation sent). False when the
   * slot has nothing else (every account spent, or the failure was not an
   * account cap): the caller goes on to rotate / the fallback list.
   */
  const advanceSlot = async (desc: SessionDescriptor, p: PendingRetry): Promise<boolean> => {
    if (p.slotStepTried || !(await canAdvanceSlot(desc, p))) return false
    p.slotStepTried = true
    const id = desc.id
    const slot = desc.accessSlot!
    const current = desc.accessProfile!.profileRef
    // The failing turn's health write must have landed before the slot is read.
    await healthWrites.get(id)
    let next: ResolvedProfileRef
    try {
      next = await resolveSlot(slotRef(slot), { ...(desc.model !== undefined ? { model: desc.model } : {}) })
    } catch (err) {
      registry.recordNotice(
        id,
        `[turn-retry] slot "${slot}" has no other account: ${err instanceof Error ? err.message : String(err)}`,
      )
      return false
    }
    if (next.profileRef === current) {
      registry.recordNotice(
        id,
        `[turn-retry] slot "${slot}" has no other open account (still resolves to "${current}")`,
      )
      return false
    }
    let targetDesc: SessionDescriptor
    try {
      if (p.kind === "stall") await registry.interruptSession?.(id)
      targetDesc = await opts.restartSession!(desc, { access: { profileRef: slotRef(slot) } })
    } catch (err) {
      registry.recordNotice(
        id,
        `[turn-retry] slot "${slot}": moving to "${next.profileRef}" failed: ${err instanceof Error ? err.message : String(err)}`,
      )
      return false
    }
    const targetId = targetDesc.id
    // The chain position is the session's, not the account's: carry it over.
    registry.patchTurnRetry(targetId, {
      fallbackStep: desc.fallbackStep ?? null,
      fallbackBase: desc.fallbackBase ?? null,
      turnRetryAttempts: null,
      turnMigrations: null,
    })
    const from = configOf(desc)
    const to: TurnRetryFallbackEffective = { ...from, accessProfileRef: next.profileRef }
    sessionEvents.emit({
      type: "session:fallback",
      sessionId: id,
      from,
      to,
      transition: "restart",
      failure: { errorClass: p.errorClass, ...(p.error ? { error: redactErrorText(p.error) } : {}) },
      ...(targetId !== id ? { newSessionId: targetId } : {}),
      ...(desc.label ? { label: desc.label } : {}),
      ts: new Date(now()).toISOString(),
    })
    registry.recordNotice(
      id,
      `[turn-retry] slot "${slot}": account "${current}" is exhausted, continuing on "${next.profileRef}" (same model ${desc.model ?? "?"})`,
    )
    sendFallbackPrompt(targetId, p)
    return true
  }

  /** Single-flight entry point: one fallback walk per session at a time. A
   *  duplicate trigger while a step is in flight is ignored with a notice. */
  const applyFallback = async (desc: SessionDescriptor, p: PendingRetry): Promise<boolean> => {
    const chain = desc.turnRetry?.fallback
    if (!chain?.length && !(await canAdvanceSlot(desc, p))) return false
    if (applyingFallback.has(desc.id)) {
      registry.recordNotice(
        desc.id,
        "[turn-retry] fallback already in progress — ignoring a duplicate trigger",
      )
      return true
    }
    applyingFallback.add(desc.id)
    try {
      if (await advanceSlot(desc, p)) return true
      return await walkFallback(desc, p)
    } finally {
      applyingFallback.delete(desc.id)
    }
  }

  /** Walk `turnRetry.fallback` forward from `fallbackStep`, apply the first
   *  eligible overlay with the least disruptive transition, then re-prompt.
   *  Returns false when the chain is exhausted (the caller reports the last
   *  failure and leaves the session idle — never a loop). */
  const walkFallback = async (desc: SessionDescriptor, p: PendingRetry): Promise<boolean> => {
    const chain = desc.turnRetry?.fallback
    if (!chain?.length) return false
    const id = desc.id
    const base = baseConfigOf(desc)
    const current = configOf(desc)
    const start = desc.fallbackStep === undefined ? 0 : desc.fallbackStep + 1
    const rejected: string[] = []
    for (let step = start; step < chain.length; step++) {
      const overlay = chain[step]!
      // `requested` may carry a `slot:<name>` access (from the overlay or the
      // frozen base); `target` is the same config with the slot resolved NOW,
      // against the current `accountSlots`. Eligibility and the "did anything
      // change" test read `target`; the restart/handoff is handed the slot
      // ref so the successor records its `accessSlot`.
      const requested = mergeOverlay(base, overlay)
      let target = requested
      if (isSlotRef(requested.accessProfileRef)) {
        try {
          target = {
            ...requested,
            accessProfileRef: (
              await resolveSlot(requested.accessProfileRef, {
                ...(requested.model !== undefined ? { model: requested.model } : {}),
              })
            ).profileRef,
          }
        } catch (err) {
          rejected.push(`fallback[${step}]: ${err instanceof Error ? err.message : String(err)}`)
          continue
        }
      }
      const why = await fallbackRejection(desc, target)
      if (why) {
        rejected.push(`fallback[${step}]: ${why}`)
        continue
      }
      const harnessChanged = target.harness !== undefined && target.harness !== current.harness
      const accessChanged =
        target.accessProfileRef !== undefined && target.accessProfileRef !== current.accessProfileRef
      const modelChanged = target.model !== undefined && target.model !== current.model
      if (!harnessChanged && !accessChanged && !modelChanged) {
        rejected.push(`fallback[${step}]: already the current config`)
        continue
      }

      let transition: SessionFallbackEvent["transition"] = "live"
      let targetDesc: SessionDescriptor | undefined
      try {
        if (p.kind === "stall") await registry.interruptSession?.(id)

        if (harnessChanged) {
          if (!opts.handoffSession) {
            rejected.push(`fallback[${step}]: cross-harness handoff is not configured`)
            continue
          }
          transition = "handoff"
          targetDesc = await opts.handoffSession(desc, {
            harness: target.harness!,
            ...(target.model !== undefined ? { model: target.model } : {}),
            ...(requested.accessProfileRef !== undefined
              ? { access: { profileRef: requested.accessProfileRef } }
              : {}),
          })
        } else if (accessChanged) {
          if (!opts.restartSession) {
            rejected.push(`fallback[${step}]: restart is not configured`)
            continue
          }
          transition = "restart"
          targetDesc = await opts.restartSession(desc, {
            ...(modelChanged ? { model: target.model } : {}),
            access: { profileRef: requested.accessProfileRef! },
          })
        } else if (registry.setModel) {
          const res = await registry.setModel(id, target.model!)
          if (res.applied) {
            transition = "live"
            targetDesc = registry.get(id) ?? desc
          } else if (
            res.reason === "requires-restart" ||
            // A sandbox session's proxy has no live model switch (the registry
            // answers `not-supported`): the restart transition re-attaches the
            // box and re-spawns the adapter on the new model, as a new session.
            (res.reason === "not-supported" && isSandboxSession(desc))
          ) {
            if (!opts.restartSession) {
              rejected.push(`fallback[${step}]: model needs a restart and restart is not configured`)
              continue
            }
            transition = "restart"
            targetDesc = await opts.restartSession(desc, { model: target.model! })
          } else {
            rejected.push(
              `fallback[${step}]: live switch not applied${res.reason ? ` (${res.reason})` : ""}`,
            )
            continue
          }
        } else {
          if (!opts.restartSession) {
            rejected.push(`fallback[${step}]: this registry cannot switch models and restart is not configured`)
            continue
          }
          transition = "restart"
          targetDesc = await opts.restartSession(desc, { model: target.model! })
        }
      } catch (err) {
        rejected.push(`fallback[${step}]: ${err instanceof Error ? err.message : String(err)}`)
        continue
      }

      const baseToStore = desc.fallbackStep === undefined ? base : (desc.fallbackBase ?? base)
      const targetId = targetDesc?.id ?? id
      registry.patchTurnRetry(targetId, {
        fallbackStep: step,
        fallbackBase: baseToStore,
        turnRetryAttempts: null,
        turnMigrations: null,
      })
      const from = current
      const event: SessionFallbackEvent = {
        type: "session:fallback",
        sessionId: id,
        from,
        to: target,
        transition,
        failure: { errorClass: p.errorClass, ...(p.error ? { error: redactErrorText(p.error) } : {}) },
        ...(targetId !== id ? { newSessionId: targetId } : {}),
        ...(desc.label ? { label: desc.label } : {}),
        ts: new Date(now()).toISOString(),
      }
      sessionEvents.emit(event)
      registry.recordNotice(
        id,
        `[turn-retry] fallback[${step}] (${transition}) from ${
          from.model ?? "the current config"
        } to ${target.model ?? "the next config"}` + (rejected.length ? `; skipped ${rejected.join("; ")}` : ""),
      )
      if (transition !== "handoff") {
        sendFallbackPrompt(targetId, p)
      }
      return true
    }
    if (rejected.length > 0) {
      registry.recordNotice(id, `[turn-retry] fallback chain exhausted: ${rejected.join("; ")}`)
    }
    return false
  }

  /**
   * Send the continuation prompt and record the outcome. The attempt must
   * already be booked by the caller; `rollback` undoes that booking when
   * admission is rejected, `extra` annotates the transcript notice (used when
   * a migration fell back to retrying on the current box).
   */
  const sendContinuation = (
    id: string,
    desc: SessionDescriptor,
    p: PendingRetry,
    attempt: number,
    opts: { rollback: () => void; extra?: string },
  ): void => {
    registry
      .enqueuePrompt(id, buildContinuationPrompt(p.error), {
        source: TURN_RETRY_PROMPT_SOURCE,
        origin: "daemon",
        ...(p.kind === "stall" ? { interrupt: true } : {}),
      })
      .then(
        () => {
          // Admission succeeded — only NOW is the retry actually "sent" (and
          // only now does the attempt it booked stick).
          const fresh = registry.get(id) ?? desc
          emit(fresh, {
            phase: "sent",
            errorClass: p.errorClass,
            attempt,
            ...(p.error ? { error: p.error } : {}),
          })
          registry.recordNotice(
            id,
            `[turn-retry] retry ${attempt}/${fresh.turnRetry?.maxRetries ?? "?"} (${p.errorClass}) — sending continuation prompt` +
              (opts.extra ? ` (${opts.extra})` : ""),
          )
        },
        err => {
          // Admission REJECTED (concurrent prompt, kill, failed resume): the
          // retry never happened — roll the booking back so it costs nothing
          // against `maxRetries`, and report it as a cancellation, never `sent`.
          const msg = err instanceof Error ? err.message : String(err)
          log(`[turn-retry] ${id}: continuation prompt rejected: ${msg}`)
          opts.rollback()
          registry.recordNotice(id, `[turn-retry] cancelled retry ${attempt}: continuation prompt rejected: ${msg}`)
          const fresh = registry.get(id) ?? desc
          emit(fresh, {
            phase: "cancelled",
            errorClass: p.errorClass,
            attempt,
            skipReason: `continuation prompt rejected: ${msg}`,
            ...(p.error ? { error: p.error } : {}),
          })
        },
      )
  }

  /**
   * A failure no same-config retry can fix (`usage-limit`): skip the backoff,
   * book the attempt, then rotate to the next model, else walk the fallback
   * chain, else give up exactly like a session that never opted in. The booked
   * attempt is rolled back when nothing could be applied, so a give-up leaves
   * no counter behind. Never throws.
   */
  const divertUsageLimit = async (desc: SessionDescriptor, p: PendingRetry): Promise<void> => {
    const id = desc.id
    const prevAttempts = desc.turnRetryAttempts
    const prevLastTurnRetryAt = desc.lastTurnRetryAt
    const rollback = (): void => {
      registry.patchTurnRetry(id, {
        turnRetryAttempts: prevAttempts ?? null,
        lastTurnRetryAt: prevLastTurnRetryAt ?? null,
      })
    }
    const nowIso = new Date(now()).toISOString()
    registry.patchTurnRetry(id, { turnRetryAttempts: p.attempt, lastTurnRetryAt: nowIso })
    // An account cap on a slot: the next account of the slot, same model,
    // beats rotating the model on the account that just ran dry.
    try {
      if (await applyingSlotStepOnly(desc, p)) return
    } catch (err) {
      log(`[turn-retry] ${id}: slot step failed: ${err instanceof Error ? err.message : String(err)}`)
    }
    try {
      const rotated = await rotateIfConfigured(desc, p, { allowRestart: true })
      if (rotated) {
        const next = rotated.restarted
        if (next && next.id !== id) {
          // A restart minted a new session and closed this one: the attempt is
          // booked on, and the continuation sent to, the session that is alive.
          const nextId = next.id
          registry.patchTurnRetry(nextId, { turnRetryAttempts: p.attempt, lastTurnRetryAt: nowIso })
          sendContinuation(nextId, next, p, p.attempt, {
            rollback: () =>
              registry.patchTurnRetry(nextId, {
                turnRetryAttempts: prevAttempts ?? null,
                lastTurnRetryAt: prevLastTurnRetryAt ?? null,
              }),
          })
        } else {
          sendContinuation(id, desc, p, p.attempt, { rollback })
        }
        return
      }
    } catch (err) {
      log(`[turn-retry] ${id}: rotation failed: ${err instanceof Error ? err.message : String(err)}`)
    }
    try {
      if (await applyFallback(desc, p)) return
    } catch (err) {
      log(`[turn-retry] ${id}: fallback failed: ${err instanceof Error ? err.message : String(err)}`)
    }
    rollback()
    const skipReason = "provider usage cap, no rotate or fallback target available (resets on its own schedule)"
    emit(desc, {
      phase: "skipped",
      errorClass: p.errorClass,
      attempt: prevAttempts ?? 0,
      skipReason,
      ...(p.error ? { error: p.error } : {}),
    })
    const capDetail = p.error
      ? buildSessionErrorDetail(p.error)
      : p.kind === "turn-end"
        ? (desc.lastTurnErrorDetail ?? buildSessionErrorDetail(undefined))
        : undefined
    registry.recordNotice(
      id,
      redactErrorText(
        `[turn-retry] not retrying: ${skipReason}` +
          (capDetail ? ` — ${formatSessionErrorDetail(capDetail)}` : ""),
      ),
    )
  }

  /**
   * `turnRetry.action: "migrate"` — move the sandbox session to a fresh box
   * (new IP) through the injected orchestration, then re-prompt "continue" on
   * the MIGRATED session. Any failure (no orchestrator wired, a session that
   * cannot be migrated, a refused spawn) leaves the old session untouched and
   * falls back to a normal retry on the current box, so a migrate rule can
   * never strand a session: the migration is booked either way (a spent
   * attempt still counts against the cap, so a broken migration path cannot
   * loop), and the fallback books a normal retry attempt.
   */
  const fireMigration = async (
    id: string,
    p: PendingRetry,
    desc: SessionDescriptor,
    nowIso: string,
  ): Promise<void> => {
    const cap = desc.turnRetry?.maxMigrations ?? 0
    const prevAttempts = desc.turnRetryAttempts
    const prevLastTurnRetryAt = desc.lastTurnRetryAt
    // `migrations` is what the session has really spent: the pre-booking count
    // when the migration never started, `p.attempt` once it was booked.
    const fallbackToRetry = (why: string, migrations: number): void => {
      emit(desc, {
        phase: "migrate-failed",
        errorClass: p.errorClass,
        attempt: p.attempt,
        skipReason: why,
        ...(p.error ? { error: p.error } : {}),
      })
      const spentAttempts = prevAttempts ?? 0
      if (spentAttempts >= (desc.turnRetry?.maxRetries ?? 0)) {
        // The retry budget is already spent: a failed migration must not book
        // an over-budget retry on top of it — report exhaustion and stop,
        // exactly like the `exhausted` decision does.
        registry.recordNotice(
          id,
          `[turn-retry] did not migrate ${p.attempt}/${cap} (${why}) — the retry budget is spent`,
        )
        const giveUp = (): void => {
          emit(desc, {
            phase: "exhausted",
            errorClass: p.errorClass,
            attempt: spentAttempts,
            ...(p.error ? { error: p.error } : {}),
          })
          registry.recordNotice(
            id,
            turnRetryGaveUpNotice({
              attempts: spentAttempts,
              errorClass: p.errorClass,
              migrations,
            }),
          )
        }
        // Like the plain `exhausted` decision, a usage cap still walks the
        // fallback chain before giving up: it needs no retry budget.
        if (p.errorClass === "usage-limit" && desc.turnRetry?.fallback?.length) {
          void applyFallback(desc, { ...p, mode: "retry", attempt: spentAttempts }).then(
            applied => {
              if (!applied) giveUp()
            },
            err => {
              log(`[turn-retry] ${id}: fallback failed: ${err instanceof Error ? err.message : String(err)}`)
              giveUp()
            },
          )
          return
        }
        giveUp()
        return
      }
      if (p.errorClass === "usage-limit") {
        // Re-prompting the same capped box cannot help: rotate / fall back instead.
        registry.recordNotice(id, `[turn-retry] did not migrate ${p.attempt}/${cap} (${why}), rotating or falling back instead`)
        void divertUsageLimit(desc, { ...p, mode: "retry", attempt: spentAttempts + 1 })
        return
      }
      registry.recordNotice(id, `[turn-retry] did not migrate ${p.attempt}/${cap} (${why}) — retrying on the current box`)
      const attempt = spentAttempts + 1
      registry.patchTurnRetry(id, { turnRetryAttempts: attempt, lastTurnRetryAt: nowIso })
      sendContinuation(id, desc, p, attempt, {
        rollback: () =>
          registry.patchTurnRetry(id, {
            turnRetryAttempts: prevAttempts ?? null,
            lastTurnRetryAt: prevLastTurnRetryAt ?? null,
          }),
        extra: "after a migration that did not run",
      })
    }

    const migrate = opts.migrateSession
    if (!migrate) return fallbackToRetry("no migration orchestrator is configured", desc.turnMigrations ?? 0)

    // Book the migration BEFORE it runs: a sandbox boot takes a while, and the
    // counter must be spent whether the migration lands or fails.
    registry.patchTurnRetry(id, { turnMigrations: p.attempt, lastTurnRetryAt: nowIso })
    let fresh: MigrateSandboxSessionResult
    try {
      fresh = await migrate(desc)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      log(`[turn-retry] ${id}: migration failed: ${msg}`)
      return fallbackToRetry(`migration failed: ${msg}`, p.attempt)
    }

    const migratedTo = fresh.descriptor.id
    // Carry the migration counter onto the NEW session: the old row is
    // retired, and without this every migration would reset the cap to zero
    // — a box that keeps hitting rate limits would migrate forever. Same for
    // the retry budget (`turnRetryAttempts`) so the fallback path on the new
    // box does not start a fresh maxRetries either.
    registry.patchTurnRetry(migratedTo, {
      turnMigrations: p.attempt,
      turnRetryAttempts: prevAttempts ?? null,
    })
    emit(desc, {
      phase: "migrated",
      errorClass: p.errorClass,
      attempt: p.attempt,
      migratedTo,
      ...(p.error ? { error: p.error } : {}),
    })
    registry.recordNotice(
      id,
      `[turn-retry] migrated ${p.attempt}/${cap} (${p.errorClass}) — the session moved to ${migratedTo}; sending continuation prompt`,
    )
    try {
      await registry.enqueuePrompt(migratedTo, buildContinuationPrompt(p.error), {
        source: TURN_RETRY_PROMPT_SOURCE,
        origin: "daemon",
      })
      registry.recordNotice(
        migratedTo,
        `[turn-retry] this session continues ${id} after a box migration (${p.errorClass})`,
      )
    } catch (err) {
      // The new box is up; if it refuses the continuation prompt the session
      // still lives there (the old one is gone), so this is a log + notice.
      const msg = err instanceof Error ? err.message : String(err)
      log(`[turn-retry] ${id}: continuation prompt on the migrated session ${migratedTo} rejected: ${msg}`)
      registry.recordNotice(migratedTo, `[turn-retry] continuation prompt rejected: ${msg}`)
    }
  }

  const fire = (id: string, p: PendingRetry): void => {
    if (pending.get(id) !== p) return
    pending.delete(id)
    registry.patchTurnRetry(id, { nextTurnRetryAt: null })
    const desc = registry.get(id)
    if (!desc) return
    const stale =
      desc.status !== "running"
        ? `session ${desc.status}`
        : p.kind === "turn-end"
          ? desc.busy === true || (desc.turnsCompleted ?? 0) !== p.turnsCompleted
            ? "the session moved on (new turn) before the retry landed"
            : undefined
          : desc.stalledSinceMs !== p.stalledSinceMs || desc.busy !== true
            ? "the stalled turn recovered or ended before the retry landed"
            : undefined
    if (stale) {
      emit(desc, { phase: "cancelled", errorClass: p.errorClass, attempt: p.attempt, skipReason: stale })
      registry.recordNotice(
        id,
        p.mode === "migrate"
          ? `[turn-retry] cancelled migration ${p.attempt}: ${stale}`
          : `[turn-retry] cancelled retry ${p.attempt}: ${stale}`,
      )
      return
    }
    const nowIso = new Date(now()).toISOString()
    if (p.mode === "migrate") {
      void fireMigration(id, p, desc, nowIso)
      return
    }
    const prevAttempts = desc.turnRetryAttempts
    const prevLastTurnRetryAt = desc.lastTurnRetryAt
    // Book the attempt BEFORE sending: a continuation turn that itself fails
    // still counts toward `maxRetries` — its turn-end can land before the
    // admission promise below settles, and the counter must already be spent.
    registry.patchTurnRetry(id, { turnRetryAttempts: p.attempt, lastTurnRetryAt: nowIso })
    rotateIfConfigured(desc, p)
      .catch(err => log(`[turn-retry] ${id}: rotation failed: ${err instanceof Error ? err.message : String(err)}`))
      .then(() =>
        sendContinuation(id, desc, p, p.attempt, {
          rollback: () =>
            registry.patchTurnRetry(id, {
              turnRetryAttempts: prevAttempts ?? null,
              lastTurnRetryAt: prevLastTurnRetryAt ?? null,
            }),
        }),
      )
  }

  /** Record a rate-limit / silent-stall against the model in the daemon-wide
   *  cooldown map, so rotation (in every session) skips it for a while. */
  const noteThrottle = (desc: SessionDescriptor, trigger: TurnRetryTrigger, errorClass: TurnErrorClass): void => {
    // A usage cap is recorded only for a session that opted into the class, so
    // a default policy's cooldown behaviour is unchanged.
    const tracked =
      errorClass === "rate-limit" ||
      errorClass === "no-output-stall" ||
      (errorClass === "usage-limit" && desc.turnRetry?.on.includes("usage-limit") === true)
    if (!tracked) return
    if (trigger.kind === "turn-end" && trigger.interrupted) return
    if (!desc.model) return
    const message = trigger.kind === "stall" ? NO_OUTPUT_STALL_MARKER : (trigger.error ?? desc.lastTurnErrorMessage)
    // A cap tied to the ACCOUNT (an empty wallet, a Go plan window) is recorded
    // on the account (`noteAccountHealth`), not on the model: another account of
    // a multi-account slot runs the same model fine, and a model cooldown would hide it.
    if (
      errorClass === "usage-limit" &&
      desc.accessProfile?.profileRef !== undefined &&
      !isPerAddressCapMessage(message)
    ) {
      return
    }
    const hint = errorClass === "rate-limit" ? extractRetryAfterMs(message) : undefined
    cooldowns.mark(desc.model, {
      durationMs: hint !== undefined && hint > 0 ? hint : (desc.turnRetry?.cooldownMs ?? TURN_ROTATE_DEFAULTS.cooldownMs),
      reason: errorClass,
      sessionId: desc.id,
    })
  }

  /** A box session's rate/usage limit is a fact about that box's egress address,
   *  whatever its own retry policy opted into: cool the address down for the
   *  model so the next boot avoids it. Runs for a session with no policy too. */
  const noteEgressThrottle = (desc: SessionDescriptor, trigger: TurnRetryTrigger): void => {
    if (!desc.sandboxEgressIp || !desc.model) return
    if (trigger.kind !== "turn-end" || trigger.reason !== "error" || trigger.interrupted) return
    const message = trigger.error ?? desc.lastTurnErrorMessage
    const errorClass = classifyTurnError(message)
    if (!isEgressHealthErrorClass(errorClass)) return
    // An empty wallet is a fact about the account, not about this box's address.
    if (isCreditExhaustedMessage(message)) return
    const retryAfter = errorClass === "rate-limit" ? extractRetryAfterMs(message) : undefined
    egressHealth.mark({
      publicIp: desc.sandboxEgressIp,
      model: desc.model,
      errorClass,
      ...(retryAfter !== undefined && retryAfter > 0 ? { durationMs: retryAfter } : {}),
      ...(desc.sandboxEgressSlot ? { slot: desc.sandboxEgressSlot } : {}),
      source: desc.id,
    })
  }

  /** A turn that ended in a usage cap or an empty wallet closes the account it
   *  was billed to, for every session and whether or not this one has a retry
   *  policy: the daemon must stop starting work on a wallet it knows is spent.
   *  A per-address cap ("Free usage limit reached") says nothing about the
   *  account and is left to the model cooldown. Fire and forget; a failed write
   *  only logs. */
  const noteAccountHealth = (desc: SessionDescriptor, trigger: TurnRetryTrigger): void => {
    const profileRef = desc.accessProfile?.profileRef
    if (!profileRef || trigger.kind !== "turn-end" || trigger.reason !== "error" || trigger.interrupted) return
    const message = trigger.error ?? desc.lastTurnErrorMessage
    if (classifyTurnError(message) !== "usage-limit" || isPerAddressCapMessage(message)) return
    const until = parseExhaustionUntil(message, now())
    const marked = accountHealth
      .mark(profileRef, {
        reason: echo(message) ?? "usage limit",
        ...(until !== undefined ? { until, untilBasis: "observed" as const } : {}),
      })
      .then(view => {
        registry.recordNotice(
          desc.id,
          `[turn-retry] account "${profileRef}" marked exhausted until ${view.until} (${view.untilBasis})`,
        )
      })
      .catch(err => log(`[turn-retry] ${desc.id}: account health write failed: ${err instanceof Error ? err.message : String(err)}`))
    healthWrites.set(desc.id, marked)
    void marked.finally(() => {
      if (healthWrites.get(desc.id) === marked) healthWrites.delete(desc.id)
    })
  }

  const handle = (id: string, trigger: TurnRetryTrigger): void => {
    const desc = registry.get(id)
    if (desc) noteEgressThrottle(desc, trigger)
    if (!desc?.turnRetry) return
    const decision = decideTurnRetry(desc, trigger, { halted: halted.has(id) })
    // The notice a person reads gets the same short, redacted detail the
    // other error surfaces carry; retry decisions themselves stay unchanged.
    const triggerErrorDetail =
      trigger.kind === "turn-end" && trigger.reason === "error"
        ? (trigger.errorDetail ?? desc?.lastTurnErrorDetail ?? buildSessionErrorDetail(trigger.error))
        : undefined
    if (decision.action !== "ignore") noteThrottle(desc, trigger, decision.errorClass)
    // `turnRetry.action: "migrate"` composes on top of the plain decision: a
    // retry-eligible failure on a sandbox session migrates the session to a
    // fresh box instead, and every other case falls back to the normal path.
    const counters = { attempts: desc.turnRetryAttempts ?? 0, migrations: desc.turnMigrations ?? 0 }
    let plan: TurnRetryActionDecision | Exclude<TurnRetryDecision, { action: "retry" }>
    if (decision.action === "retry") {
      plan = decideTurnRetryAction(decision, desc.turnRetry, desc, counters)
    } else if (decision.action === "divert" && desc.turnRetry.action === "migrate") {
      // A new box is a new IP: the one move that fixes a per-IP usage cap. Only
      // the migrate outcome is taken; any other (not a sandbox session, cap
      // spent) leaves the plain divert to rotate / fall back.
      const moved = decideTurnRetryAction(
        { action: "retry", errorClass: decision.errorClass, attempt: decision.attempt, delayMs: 0, error: decision.error },
        desc.turnRetry,
        desc,
        counters,
      )
      plan = moved.action === "migrate" ? moved : decision
    } else {
      plan = decision
    }
    // The base backoff stays the schedule for a migration too (the action
    // decision deliberately carries no delay of its own).
    const baseDelayMs = decision.action === "retry" ? decision.delayMs : 0
    switch (plan.action) {
      case "ignore":
        return
      case "skip": {
        const finishSkip = (): void => {
          emit(desc, {
            phase: "skipped",
            errorClass: plan.errorClass,
            attempt: desc.turnRetryAttempts ?? 0,
            skipReason: plan.skipReason,
            ...(plan.error ? { error: plan.error } : {}),
          })
          const detailText =
            triggerErrorDetail && !plan.skipReason.includes(triggerErrorDetail.message)
              ? ` — ${formatSessionErrorDetail(triggerErrorDetail)}`
              : ""
          registry.recordNotice(id, redactErrorText(`[turn-retry] not retrying: ${plan.skipReason}${detailText}`))
        }
        // AIP-46: a CLASSIFIED failure walks the fallback chain even when it
        // is not retryable. Auth and usage-limit go straight to the chain (no
        // same-config retry); `other`, interrupted turns and governance-halted
        // sessions never reach this branch.
        const canFallBack =
          (plan.errorClass === "auth" || plan.errorClass === "usage-limit") &&
          !plan.toolCallsBlocked &&
          ((desc.turnRetry?.fallback?.length ?? 0) > 0 ||
            (plan.errorClass === "usage-limit" && desc.accessSlot !== undefined)) &&
          desc.status === "running" &&
          !(trigger.kind === "turn-end" && trigger.interrupted) &&
          !halted.has(id)
        if (!canFallBack) {
          finishSkip()
          return
        }
        const p: PendingRetry = {
          kind: trigger.kind,
          errorClass: plan.errorClass,
          attempt: desc.turnRetryAttempts ?? 0,
          ...(plan.error ? { error: plan.error } : {}),
        }
        void applyFallback(desc, p).then(
          applied => {
            if (!applied) finishSkip()
          },
          err => {
            log(
              `[turn-retry] ${id}: fallback failed: ${err instanceof Error ? err.message : String(err)}`,
            )
            finishSkip()
          },
        )
        return
      }
      case "divert": {
        void divertUsageLimit(desc, {
          kind: trigger.kind,
          errorClass: plan.errorClass,
          attempt: plan.attempt,
          ...(plan.error ? { error: plan.error } : {}),
        })
        return
      }
      case "exhausted":
      case "give-up": {
        const finish = (): void => {
          emit(desc, {
            phase: "exhausted",
            errorClass: plan.errorClass,
            attempt: plan.attempts,
            ...(plan.error ? { error: plan.error } : {}),
          })
          registry.recordNotice(
            id,
            turnRetryGaveUpNotice({
              attempts: plan.attempts,
              errorClass: plan.errorClass,
              // A `give-up` (both caps spent) names the migrations too; a plain
              // `exhausted` (retry budget spent, nothing migrated) keeps the
              // wording it always had.
              ...(plan.action === "give-up" ? { migrations: plan.migrations } : {}),
            }),
          )
        }
        if (
          plan.action === "exhausted" &&
          (desc.turnRetry?.fallback?.length || (plan.errorClass === "usage-limit" && desc.accessSlot !== undefined))
        ) {
          const p: PendingRetry = {
            kind: trigger.kind,
            errorClass: plan.errorClass as TurnRetryClass,
            attempt: plan.attempts,
            ...(plan.error ? { error: plan.error } : {}),
          }
          void applyFallback(desc, p).then(
            applied => {
              if (!applied) finish()
            },
            err => {
              log(
                `[turn-retry] ${id}: fallback failed: ${err instanceof Error ? err.message : String(err)}`,
              )
              finish()
            },
          )
          return
        }
        finish()
        return
      }
      case "retry": {
        if (plan.note) registry.recordNotice(id, `[turn-retry] no migration: ${plan.note}`)
        const p: PendingRetry = {
          kind: trigger.kind,
          errorClass: plan.errorClass,
          attempt: plan.attempt,
          ...(plan.error ? { error: plan.error } : {}),
          ...(trigger.kind === "turn-end"
            ? { turnsCompleted: desc.turnsCompleted ?? 0 }
            : { stalledSinceMs: desc.stalledSinceMs }),
        }
        p.timer = setTimer(() => fire(id, p), plan.delayMs)
        pending.set(id, p)
        registry.patchTurnRetry(id, { nextTurnRetryAt: new Date(now() + plan.delayMs).toISOString() })
        emit(desc, {
          phase: "scheduled",
          errorClass: plan.errorClass,
          attempt: plan.attempt,
          delayMs: plan.delayMs,
          ...(plan.error ? { error: plan.error } : {}),
        })
        registry.recordNotice(
          id,
          `[turn-retry] ${plan.errorClass}: retry ${plan.attempt}/${desc.turnRetry.maxRetries} in ${Math.round(plan.delayMs / 1000)}s`,
        )
        return
      }
      case "migrate": {
        // The delay comes from the base decision (the pure action decision
        // carries only the migration number); the counter booked is
        // `turnMigrations`, not `turnRetryAttempts`.
        const p: PendingRetry = {
          kind: trigger.kind,
          errorClass: plan.errorClass,
          attempt: plan.attempt,
          mode: "migrate",
          ...(plan.error ? { error: plan.error } : {}),
          ...(trigger.kind === "turn-end"
            ? { turnsCompleted: desc.turnsCompleted ?? 0 }
            : { stalledSinceMs: desc.stalledSinceMs }),
        }
        p.timer = setTimer(() => fire(id, p), baseDelayMs)
        pending.set(id, p)
        registry.patchTurnRetry(id, { nextTurnRetryAt: new Date(now() + baseDelayMs).toISOString() })
        emit(desc, {
          phase: "scheduled",
          errorClass: plan.errorClass,
          attempt: plan.attempt,
          delayMs: baseDelayMs,
          ...(plan.error ? { error: plan.error } : {}),
        })
        registry.recordNotice(
          id,
          `[turn-retry] ${plan.errorClass}: migrate ${plan.attempt}/${desc.turnRetry.maxMigrations} to a fresh box in ${Math.round(baseDelayMs / 1000)}s`,
        )
        return
      }
    }
  }

  const unsubs = [
    sessionEvents.on("session:turn-end", ev => {
      const desc = registry.get(ev.sessionId)
      if (desc && ev.reason === "error") {
        noteAccountHealth(desc, {
          kind: "turn-end",
          reason: ev.reason,
          ...(ev.error !== undefined ? { error: ev.error } : {}),
          ...(ev.interrupted ? { interrupted: true } : {}),
        })
      } else if (
        desc?.accessProfile?.profileRef &&
        !ev.interrupted &&
        ev.error === undefined &&
        !NON_CLEAN_REASONS.has(ev.reason ?? "")
      ) {
        // A clean turn proves the account works: drop any closed/probing entry.
        void accountHealth.clear(desc.accessProfile.profileRef).catch(() => undefined)
      }
      if (desc && !desc.turnRetry && ev.reason === "error") {
        // No retry policy to run, but the failure still says something about the box's egress address.
        noteEgressThrottle(desc, {
          kind: "turn-end",
          reason: ev.reason,
          ...(ev.error !== undefined ? { error: ev.error } : {}),
          ...(ev.interrupted ? { interrupted: true } : {}),
        })
      }
      if (!desc?.turnRetry) return
      // Any turn-end supersedes a pending retry for this row (a stall that
      // finally errored on its own, a user prompt that ran meanwhile).
      cancel(ev.sessionId, "a newer turn ended first")
      if (ev.reason === "error") {
        handle(ev.sessionId, {
          kind: "turn-end",
          reason: ev.reason,
          ...(ev.error !== undefined ? { error: ev.error } : {}),
          ...(ev.errorDetail !== undefined ? { errorDetail: ev.errorDetail } : {}),
          ...(ev.interrupted ? { interrupted: true } : {}),
          ...(ev.toolCalls ? { toolCalls: ev.toolCalls } : {}),
        })
        return
      }
      const clean = !ev.interrupted && !NON_CLEAN_REASONS.has(ev.reason ?? "") && ev.error === undefined
      if (
        clean &&
        (desc.turnRetryAttempts !== undefined ||
          desc.lastTurnRetryAt !== undefined ||
          desc.turnMigrations !== undefined)
      ) {
        registry.patchTurnRetry(ev.sessionId, { turnRetryAttempts: null, turnMigrations: null, lastTurnRetryAt: null })
      }
    }),
    sessionEvents.on("session:stalled", ev => {
      if (pending.has(ev.sessionId)) return
      handle(ev.sessionId, { kind: "stall" })
    }),
    sessionEvents.on("session:stall-cleared", ev => {
      if (pending.get(ev.sessionId)?.kind === "stall") cancel(ev.sessionId, "the stalled turn produced output again")
    }),
    sessionEvents.on("session:exited", ev => {
      cancel(ev.sessionId, "session exited")
    }),
    sessionEvents.on("policy:failed", ev => {
      const desc = registry.get(ev.sessionId)
      if (!desc?.turnRetry) return
      halted.add(ev.sessionId)
      cancel(ev.sessionId, "a governance policy failed for this session")
    }),
  ]

  return {
    dispose() {
      for (const u of unsubs) u()
      for (const p of pending.values()) {
        if (p.timer !== undefined) clearTimer(p.timer)
      }
      pending.clear()
    },
    pendingIds: () => [...pending.keys()],
  }
}
