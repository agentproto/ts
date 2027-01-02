/**
 * In-place resume eligibility and restart-policy types of the sessions
 * registry: `isResumable` / `canResume`, the resume attempt cap,
 * `ResumeDisabledError`, `RestartPolicy`, crash reasons and the eager
 * resume / retirement outcome types.
 * Moved verbatim out of `sessions.ts`, which re-exports the public names.
 */
import type { SessionDescriptor } from "../sessions/types.js"

/**
 * Eligibility predicate for in-place resume of a dead row (§5 of the
 * session-survivability contract). True only for an agent-cli session that
 * carries everything the resume path needs — an `adapterSlug`, the
 * provider-native `adapterSessionId` that ACP `loadSession` rehydrates the
 * conversation from, and a `cwd` to re-spawn the adapter in — and that isn't
 * archived. PTY (`pty: true`) and generic `command` rows are never in-place
 * resumable: a PTY is raw screen+shell state the daemon can't reconstruct, and
 * a `command` is a one-shot. Both revive only via new-id `session_restart`.
 *
 * The EAGER resume-on-boot pass (PR-4) layers `endedReason === "daemon-restart"`
 * on TOP of this base predicate, so it never resurrects an operator kill. That
 * clause is deliberately NOT here: the lazy resume-on-prompt path treats a
 * deliberate prompt to a killed row as explicit operator intent and honours it
 * (§5). Keeping the base predicate free of the reason check is what lets PR-4
 * add the stricter gate without changing lazy behaviour.
 */
/** A session running in a provider box this daemon owns (`agent_start.sandbox`):
 *  remote with a `sandboxId`. A `device:` spawn runs on a paired host's own
 *  daemon — no metered box of ours to tear down — so it is excluded. */
export function isProviderBoxSession(desc: SessionDescriptor): boolean {
  return (
    desc.remote === true &&
    typeof desc.sandboxId === "string" &&
    desc.sandboxId.length > 0 &&
    desc.sandboxProvider?.startsWith("device:") !== true
  )
}

export function isResumable(desc: SessionDescriptor): boolean {
  return (
    desc.kind === "agent-cli" &&
    !desc.hostGrantFingerprint &&
    !!desc.adapterSlug &&
    !!desc.adapterSessionId &&
    !!desc.cwd &&
    !desc.archived &&
    // Held for the boot reattach pass — reviving it in place now would race
    // the live box session it is about to re-attach to.
    desc.hostDetached !== true
  )
}

/**
 * Which death `markCrashed` is recording. Both leave the row equally dead
 * and equally lazy-resumable — this only picks the `lastError`/banner
 * wording, so whoever reads the row afterwards knows which liveness axis
 * actually failed.
 *
 *   - `"process-gone"`     — the pid probe came back dead (`processAlive:
 *     false`). The original, and still the common, crash shape.
 *   - `"transport-closed"` — the adapter's JSON-RPC stream is closed while
 *     its process is (or may be) alive: `AgentSessionLike.isConnected()`
 *     returned false. Invisible to the pid probe, which is exactly why this
 *     ground exists.
 */
export type SessionCrashReason = "process-gone" | "transport-closed"

/** The `lastError` / `[crashed]` banner text for each {@link
 *  SessionCrashReason}. One function so the descriptor field, the ring
 *  buffer line and the durable transcript notice can never word the same
 *  crash three different ways. */
export function crashReasonText(reason: SessionCrashReason, pid: number | null | undefined): string {
  return reason === "transport-closed"
    ? `adapter connection closed (pid ${pid ?? "?"} may still be running) — session crashed`
    : `adapter process gone (pid ${pid}) — session crashed`
}

/**
 * Cap on consecutive FAILED in-place resume attempts before a session stops
 * being auto-resumed (§5 "Cap/backoff — no resurrect-forever"). A session whose
 * adapter crashes on every resume must not be retried on every prompt forever,
 * and — because `resumeAttempts` is PERSISTED — this also bounds a launchd
 * KeepAlive daemon crash-loop: across N daemon boots the eager pass (PR-4)
 * re-attempts each broken row at most this many times TOTAL, not N×cap. Named
 * (not an inline `3`) so the lazy path, the eager pass, and the tests all agree
 * on the number.
 */
export const MAX_RESUME_ATTEMPTS = 3

/**
 * `interruptedAtBoot` value a graceful shutdown parks on a row it cuts off
 * mid-turn — "interrupted by the restart in progress; the next boot claims
 * it". The boot id that will follow isn't known yet, and leaving the field
 * empty would be indistinguishable from a row persisted before the marker
 * existed (an older restart). Never survives a boot reload.
 */
export const INTERRUPTED_PENDING_BOOT = "pending-next-boot"

/**
 * Cap-aware eligibility for in-place resume: `isResumable` (the descriptor has
 * everything the resume path needs) AND the session hasn't already burned
 * through `MAX_RESUME_ATTEMPTS` consecutive failed attempts. This is the shared
 * gate the lazy resume-on-prompt path enforces (fail loud with
 * `ResumeDisabledError` once it returns false on a resumable row) and that the
 * eager resume-on-boot pass (PR-4) reuses — the eager pass layers
 * `endedReason === "daemon-restart"` on top, exactly as it layers that clause
 * on `isResumable`. Kept separate from `isResumable` so the base
 * eligibility (kind/essentials/not-archived) and the attempt cap stay
 * independently testable.
 */
export function canResume(desc: SessionDescriptor): boolean {
  return isResumable(desc) && (desc.resumeAttempts ?? 0) < MAX_RESUME_ATTEMPTS
}

/**
 * Thrown by the lazy resume path when a resumable session has already failed to
 * resume `MAX_RESUME_ATTEMPTS` times in a row (`canResume` false on a row that
 * `isResumable`). Fail-loud and terminal: no further adapter spawn is
 * attempted, and the prompter is told to fall back to new-id `session_restart`
 * rather than re-prompting a session that will never come back in place. Carries
 * the id + attempt count so ingress layers can report a structured error.
 */
export class ResumeDisabledError extends Error {
  readonly sessionId: string
  readonly attempts: number
  constructor(sessionId: string, attempts: number) {
    super(
      `resume disabled after ${MAX_RESUME_ATTEMPTS} failed attempts — use session_restart`,
    )
    this.name = "ResumeDisabledError"
    this.sessionId = sessionId
    this.attempts = attempts
  }
}

/**
 * Opt-in auto-restart policy (restart-scheduler, PR-2 of the crash-detect
 * chantier). Absent (the default) ⇒ a dead session just sits there,
 * lazy-resumable on the next prompt, exactly like today. When set, the
 * restart-scheduler proactively drives `maybeResumeAgent` on an eligible
 * death instead of waiting for a prompt — see `restart-scheduler.ts`.
 */
export interface RestartPolicy {
  /** Which automatic death reasons trigger a restart: `"crashed"` (the
   *  crash-detect sweep found the adapter process gone), `"error"` (an
   *  unexpected turn error with no other intentional `endedReason`), and/or
   *  `"sandbox-gone"` (a box session whose BOX is gone — lifetime cap,
   *  provider reclaim, unrecoverable unreachability; revived by moving to a
   *  fresh box via the `session_restart` path instead of in-place revival,
   *  see `restart-scheduler.ts` + `sandbox-gone.ts`). Never restarts a clean
   *  exit, an operator `kill()`, `"idle-reaped"`, or a `"daemon-restart"`
   *  regardless of this list — see `isEligibleForRestart` in
   *  `restart-scheduler.ts`. */
  on: ("crashed" | "error" | "sandbox-gone")[]
  /** Rolling-window crash-loop cap: once this many restarts have fired
   *  within `windowMs`, the scheduler gives up (stamps a terminal
   *  `[crash-loop]` line and leaves the row dead) instead of scheduling
   *  another. Reset by a sustained healthy turn-end. */
  maxRetries: number
  /** The rolling window (ms) `maxRetries` counts restarts over. */
  windowMs: number
  /** First restart's backoff delay (ms), before `factor` compounds it. */
  baseDelayMs: number
  /** Exponential backoff multiplier applied per consecutive restart
   *  (`baseDelayMs * factor ** attempt`, attempt 0-indexed). */
  factor: number
  /** Backoff ceiling (ms) — the computed delay never grows past this. */
  maxDelayMs: number
  /** Reserved for a future explicit resume-vs-fresh-spawn toggle. This PR
   *  always revives in place via `maybeResumeAgent`; the field is accepted
   *  and persisted but not yet read. */
  resume?: boolean
}

/**
 * The policy `daemon.sandboxGoneRestartDefault` stamps on a BOX session that
 * was spawned with no explicit `restartPolicy` (`createSessionsRegistry`'s
 * `boxRestartPolicyDefault`). Deliberately narrow: ONLY `"sandbox-gone"` —
 * a box moving to a fresh box when its box is gone — so opting in never also
 * opts a session into classic `crashed`/`error` in-place revival. The caps
 * mirror a conservative crash-loop budget: three moves inside ten minutes,
 * then the scheduler gives up with its usual `[crash-loop]` notice.
 */
export const SANDBOX_GONE_DEFAULT_RESTART_POLICY: RestartPolicy = {
  on: ["sandbox-gone"],
  maxRetries: 3,
  windowMs: 600_000,
  baseDelayMs: 5_000,
  factor: 2,
  maxDelayMs: 60_000,
}

/** Why an eager (boot-time) in-place resume of one row was skipped without
 *  ever reaching the adapter. Distinct from a `failed` outcome (the adapter WAS
 *  asked and refused / the worktree was gone): a skip is a decision made from
 *  the descriptor alone. */
export type EagerResumeSkipReason =
  /** No such session in the registry (raced a forget). */
  | "unknown"
  /** Already has a live agent session — nothing to resume (idempotent). */
  | "already-live"
  /** Fails the base `isResumable` predicate (not agent-cli / no
   *  adapterSessionId / archived / PTY / command). */
  | "not-resumable"
  /** Resumable, but didn't die from a daemon restart — the eager pass never
   *  resurrects operator kills / errored / naturally-exited rows (§5). */
  | "not-daemon-restart"
  /** Already burned through `MAX_RESUME_ATTEMPTS` — the persisted cap (§5). */
  | "cap-exhausted"
  /** `worktreeId` is pinned but the marker at `cwd` names a different
   *  generation (or is gone) — refuse to resume into the wrong worktree (§5). */
  | "worktree-generation-mismatch"
  /** Retired (`isRetired`): archived, deliberately ended, superseded or
   *  `retiredAt`-stamped — never revived by an automatic pass. */
  | "retired"
  /** Ran in a provider box (`isProviderBoxSession`): its `cwd` only exists
   *  inside the box, so it can never be resumed in place on the host. The
   *  sandbox reattach pass or `session_restart` owns it. */
  | "provider-box"

/** Why an eager in-place resume of one row failed after being attempted. */
export type EagerResumeFailReason =
  /** `cwd` no longer exists on disk (worktree GC'd/removed) — counts a resume
   *  attempt, same as a spawn that failed (§5). */
  | "cwd-missing"
  /** The adapter was asked and declined (returned null / threw — typically
   *  "session not found") or the resume hook is unwired. The row is left
   *  dead-but-lazy-resumable — the eager pass NEVER fresh-spawns (an unprompted
   *  fresh spawn burns tokens for nothing; that fallback is `session_restart`
   *  territory only). */
  | "resume-failed"

/** Why a row was retired — lets cleanup tell "gone for good" (archived /
 *  forgotten: drop its follows/sentinels) from "closed but keep the wiring so
 *  the supervisor can migrate it" (killed). */
export type SessionRetiredCause = "killed" | "archived" | "forgotten" | "continued"

export interface SessionRetiredEvent {
  sessionId: string
  cause: SessionRetiredCause
  /** Direct successor, when there is one. */
  continuedTo?: string
}

/** Outcome of a single eager (boot-time) in-place resume — the per-row result
 *  the bounded boot pass tallies into its summary. */
export type EagerResumeOutcome =
  | { status: "resumed" }
  | { status: "skipped"; reason: EagerResumeSkipReason }
  | { status: "failed"; reason: EagerResumeFailReason }
