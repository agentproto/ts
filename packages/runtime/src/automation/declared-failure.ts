/**
 * A scheduled session with no parent can still declare that its run failed.
 *
 * A session launched by a scheduled job (a cron job or a routine) has no
 * `parentSessionId`, so `message_parent` used to refuse it with "no recorded
 * parent" and the run was recorded as `ok` even when the agent knew it had
 * failed. This module is the small contract between the three places that
 * need to agree on that case, without threading a new dependency through the
 * gateway:
 *
 *   - the scheduler registers a {@link DeclaredFailureHost} for its session
 *     registry (it alone knows which sessions it launched);
 *   - `message_parent` (agent side) asks the host for the declaration;
 *   - the scheduler reads the declaration when the run's turn ends and records
 *     the run as `errored` with {@link DECLARED_FAILURE_REASON}.
 *
 * A declaration is explicit (`kind: "blocker"` through `message_parent`),
 * never inferred from free text. The session's own `origin` label is NOT
 * trusted: `origin` is a free field of `agent_start`. The host only knows a
 * session as scheduled when this pass created it: a session `agent_start`
 * handed back from a dedupe (`deduped: true`) belongs to another run.
 */

import { redactUrls } from "../webhook-egress/delivery.js"

/** The `reason` recorded on a run whose session declared a failure. */
export const DECLARED_FAILURE_REASON = "declared-failure"

/** Longest declaration text kept, in characters (it leaves the daemon in a notice). */
export const DECLARED_FAILURE_MAX_CHARS = 500

/**
 * Where a declaration went:
 * `owner` / `creator` — a live session got a notice;
 * `operator` — no live session, but the operator's global webhook is set and
 *   will receive the run's `cron:failed` event;
 * `none` — nobody could be told. The declaration is still recorded on the
 *   run, and visible in `cron_get` and `cron_runs` (and in `daemon_health` once the job pauses).
 */
export type DeclaredFailureDelivery = "owner" | "creator" | "operator" | "none"

export interface DeclaredFailure {
  /** Bounded, secret-masked text of the FIRST declaration of the run. */
  text: string
  at: string
  delivered: DeclaredFailureDelivery
  /** The session that got the notice, for `owner` / `creator`. */
  recipient?: string
  /** True when the operator had stopped the run: the declaration is kept but nothing was reported. */
  stopped?: boolean
  /** False when this call repeated an earlier declaration of the same run (nothing new was sent). */
  first: boolean
}

export interface ForwardedReport {
  delivered: "owner" | "creator"
  recipient: string
}

export interface DeclaredFailureHost {
  /** True when the scheduler itself launched this session (not a claim made by the session). */
  launched(sessionId: string): boolean
  /** Record a failure declaration for a launched session and tell its recipient. One notice per run. */
  declare(sessionId: string, text: string): Promise<DeclaredFailure | undefined>
  /** Forward a non-failure report to the job's live owner or creator. `undefined`: nobody to tell. */
  forward(sessionId: string, text: string, kind: string): Promise<ForwardedReport | undefined>
}

const hosts = new WeakMap<object, DeclaredFailureHost>()

/** Called by the scheduler for the registry it launches sessions in. */
export function attachDeclaredFailureHost(registry: object, host: DeclaredFailureHost): void {
  hosts.set(registry, host)
}

export function declaredFailureHostOf(registry: object): DeclaredFailureHost | undefined {
  return hosts.get(registry)
}

/**
 * Bound and mask a declaration before it is stored or sent anywhere. Reuses
 * the credential masker the sandbox preflight applies to box output, loaded on
 * first use so this module adds no import cycle to the gateway.
 */
export async function sanitizeDeclaration(text: string): Promise<string> {
  const { redactProbeText } = await import("../sandbox/preflight.js")
  const flat = redactProbeText(redactUrls(text)).replace(/\s+/g, " ").trim()
  return flat.length > DECLARED_FAILURE_MAX_CHARS ? `${flat.slice(0, DECLARED_FAILURE_MAX_CHARS - 1)}…` : flat
}

// The operator's channel is the global notify webhook. The notifier registers
// a probe so a declaration only claims `operator` when something is set.
let operatorChannelProbe: (() => boolean) | undefined

export function setOperatorChannelProbe(probe: (() => boolean) | undefined): void {
  operatorChannelProbe = probe
}

export function operatorChannelReachable(): boolean {
  try {
    return operatorChannelProbe?.() === true
  } catch {
    return false
  }
}

/** What `message_parent` answers a scheduled session. */
export interface ScheduledReportAnswer {
  ok: boolean
  /** Text for the agent (JSON string on success, a message on refusal). */
  text: string
}

/**
 * `message_parent` for a session with no parent. `undefined`: this is not a
 * session the scheduler launched, the caller keeps its "no recorded parent"
 * error.
 */
export async function answerParentlessReport(
  registry: object,
  sessionId: string,
  input: { message: string; kind?: string },
): Promise<ScheduledReportAnswer | undefined> {
  const host = declaredFailureHostOf(registry)
  if (!host?.launched(sessionId)) return undefined
  const kind = input.kind ?? "report"
  if (kind === "blocker") {
    const d = await host.declare(sessionId, input.message)
    if (!d) return undefined
    const note = d.stopped
      ? "The operator had stopped this run, so it is not reported as a failure and nothing was sent."
      : !d.first
      ? "This run already declared a failure: the first declaration is kept and nothing new was sent."
      : d.delivered === "none"
        ? "No one could be reached. The failure is recorded on this run when it ends, unless an operator stops it first, and shows in cron_get and cron_runs."
        : d.delivered === "operator"
          ? "No live owner. The operator webhook is told when the run is recorded, unless an operator stops the run first."
          : "The owner was told. The run is recorded as failed when it ends, unless an operator stops it first."
    return {
      ok: true,
      text: JSON.stringify({
        ok: true,
        declaredFailure: true,
        delivered: d.delivered,
        ...(d.recipient ? { recipient: d.recipient } : {}),
        ...(d.first ? {} : { duplicate: true }),
        ...(d.stopped ? { runStopped: true } : {}),
        note,
      }),
    }
  }
  const sent = await host.forward(sessionId, input.message, kind)
  if (sent) return { ok: true, text: JSON.stringify({ ok: true, delivered: sent.delivered, recipient: sent.recipient }) }
  return {
    ok: false,
    text:
      "message_parent: this session was started by a schedule and has no parent, and its job has no live owner to " +
      "receive this report. To declare that this run failed, send the message with kind: \"blocker\": it is recorded " +
      "on the run and the run counts as a failure.",
  }
}
