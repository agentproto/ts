/**
 * Completion-policy supervisor — WP1 + WP2 + WP3 + WP4 + WP5 + WP6 + WP7 + WP-D.
 *
 * WP7 (judge-gate): a gate may be a judge AGENT instead of a shell command —
 * `gate: { judge: { harness, model?, prompt, timeoutMs? } }`. When the trigger
 * fires the supervisor spawns a short-lived agent (resolveAgentAdapter →
 * spawnAgent), prompts it with the rubric (+ a minimal context tail of the
 * watched session output), waits for its turn-end on the bus, reads the final
 * reply and parses the LAST `VERDICT: PASS|FAIL` line (case-insensitive). PASS
 * = gate pass (then-action), FAIL = gate fail (existing nudge/escalate path).
 * Fail-safe: no resolver / spawn fail / timeout (default 120s) / unparseable
 * verdict → FAIL (+ reason on state.error). The judge session is ALWAYS killed
 * when the gate settles. The judge runs while the policy holds its `gating`
 * slot, so it is accounted for in the WP6 concurrency cap. Persistence: a judge
 * gate left in `gating` at crash is re-armed to `watching` like any active
 * policy and simply re-runs the judge — no in-flight judge is persisted.
 *
 * WP-D (structured verdict): a judge may OPTIONALLY answer with a fenced JSON
 * block (`{decision, summary?, findings?}`, `findings: [{severity, file?,
 * note}]`) instead of (immediately before) the plain `VERDICT:` line —
 * `parseJsonVerdict` is tried first, falling back to the WP7 text-line parser
 * `parseVerdict` when no JSON block validates. Either way `decision` alone
 * drives pass/fail; `findings`' severities are never thresholded by the
 * engine (see `JudgeVerdict`'s doc in `session-event-bus.ts` for the
 * argument). The result is persisted as `PolicyRunState.verdict`, overwritten
 * — not merged — on every gate run, and echoed on `policy:passed` /
 * `policy:failed`. Fail-safe is unchanged: an unparseable-by-either-path
 * reply still FAILs and leaves `verdict` unset.
 *
 * WP-D also lets a judge gate pick its own billing identity —
 * `JudgeGateSpec.judge.access`/`route`/`mode` passthrough to the judge spawn
 * (see `runJudge`) — so a rate-limited/revoked default wallet doesn't have to
 * fail every judge gate in the daemon. A ranked, automatic-fail-over WALLET
 * LADDER across multiple profiles is explicitly OUT of scope here (see
 * `runJudge`'s doc) — this is a single explicit pin, not fail-over.
 *
 * State machine per attached policy:
 *   watching → gating → acting → done
 *                    ↘ nudging (retries < maxRetries) → watching  (gate failed, nudge sent)
 *                    ↘ blocked                                     (gate failed, retries exhausted)
 *                    ↘ awaiting-ack → done       (then:"commit" + requireHumanAck, ack approve)
 *                                  ↘ cancelled    (ack reject)
 *   watching → cancelled  (watched session exited before turn-end)
 *
 * Trigger: session:turn-end on the watched session(s).
 * Gate: optional shell command via the same allowlist + cwd-anchor as
 *       command_execute. exit 0 = pass.
 * Action (then:"emit"): emits policy:passed / policy:failed on the bus
 *       (readable via session_events_poll).
 *
 * WP5 (then:"commit"): on a GREEN gate, prepare a host-side git commit in the
 * watched session's cwd — `git add -- <explicit paths>` then `git commit -m
 * <message>` via the same allowlisted runCommand path (argv array, shell:false).
 * GUARDRAILS: never `git add -A`/glob, never `git push`, never `--force`, never
 * a branch the policy didn't ask for (commits the cwd's current branch), message
 * passed as argv (no shell injection), empty paths → error (no commit). A `--`
 * separator precedes the paths so a path can never be parsed as a git flag.
 * "nothing to commit" is treated as SUCCESS (idempotent re-commit after a
 * restart). `requireHumanAck` defaults to TRUE: the gate-green transition goes
 * to `awaiting-ack` and emits `policy:commit-ready` (paths + message) instead of
 * committing; the commit runs only on `policy_ack(approve:true)` →
 * `policy:committed` (+ sha) → done; `approve:false` → cancelled. With
 * `requireHumanAck:false` the commit runs directly at the green gate.
 * onFail (WP2): when gate fails, re-prompts the session(s) (sendPrompt) up to
 *       maxRetries times, then transitions to blocked + emits policy:failed.
 *
 * WP3: persists PolicyRunState + input to ~/.agentproto/policies.json (or an
 * injected persistPath). Debounced async write on every transition; sync flush
 * at shutdown(). On boot, active policies (watching/gating/nudging/acting) are
 * re-armed to "watching" and re-subscribed to the bus. Terminal states (done/
 * blocked/cancelled) are kept for history. Session absent at reload → cancelled.
 *
 * WP6 (DAG + concurrency cap):
 *   - CHAINING: a policy may declare `next` — a recursive AttachPolicyInput.
 *     When the policy reaches `done` (emit-passed or commit-committed), the
 *     supervisor automatically attaches `next` as a fresh completion policy on
 *     the session(s) named in its own spec (chaining policies over EXISTING
 *     sessions — this WP does NOT spawn new sessions). The child's policyId is
 *     recorded on the parent as `nextPolicyId`. Chaining is idempotent (a parent
 *     already carrying a `nextPolicyId` never re-chains, so a re-armed/re-acked
 *     parent after a restart won't double-attach). `next` persists as part of the
 *     parent's `input`, so the whole chain survives a restart.
 *   - CONCURRENCY CAP: a daemon-wide cap (`concurrencyCap`, default 8) on how
 *     many policies may be in `gating`/`acting` at once. When a trigger fires
 *     and the cap is already saturated, the policy parks in `queued` (a FIFO
 *     gate queue) instead of gating. As each active policy settles (done /
 *     blocked / awaiting-ack / back-to-watching after a nudge), the queue is
 *     pumped and the oldest queued policy proceeds to gate. Queued policies hold
 *     NO slot, so a chained DAG can't deadlock behind the cap. The queued state
 *     persists and is re-armed to `watching` on reload (then re-evaluated).
 *
 * WP4 (fan-in): a policy may watch a GROUP of sessions (`sessionIds`). The gate
 * runs ONCE, only after EVERY member of the group has finished its turn. Members
 * are tracked in an idempotent `pending` set: a member is removed on its first
 * `session:turn-end`; a repeated turn-end for an already-removed member is a
 * no-op (no double-count). When the set empties → gating.
 *
 * A member that emits `session:exited` is treated as "this member is done": it
 * is removed from the pending set exactly like a turn-end (a dead session will
 * never emit one), so a partially-crashed group can still complete. If every
 * member exits, the set empties and the gate runs once. The one exception is the
 * degenerate group of size 1 (the legacy single-`sessionId` form): a lone
 * watched session that exits has nothing left to gate on, so the policy is
 * cancelled — preserving the original single-session contract.
 *
 * Back-compat: the legacy `sessionId` (single) form is a group of one. `state.
 * sessionId` is retained as the group's representative (group[0]) and is the id
 * carried on policy:passed / policy:failed events.
 */

import { agentprotoHome } from "../agentproto-home.js"
import { randomUUID } from "node:crypto"
import { basename, dirname } from "node:path"
import { resolve } from "node:path"
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  promises as fsp,
} from "node:fs"
import { adapterConfigDirFor, isResumable, mintSessionId, SESSION_ID_ENV, WORKSPACE_SLUG_ENV, type SessionsRegistry } from "../sessions/contract.js"
import { removedHarnessMessage } from "../harness-slug-hint.js"
import { withSessionCommandGuardEnv } from "../command-guard-shim.js"
import type { SessionEventBus, JudgeVerdict, VerdictSeverity } from "../sessions/event-bus.js"; import { loadWorktreeSessionEnv } from "../git/session-env-file.js"
import type { AgentAdapterResolver } from "../http/http-adapter-types.js"
import type { CostBudget } from "@agentproto/auth"
import { collectSessionSnapshots } from "../accounts/usage-rollup-service.js"
import { parseWindow, rollupUsage } from "../accounts/usage-rollup.js"
import { evaluateCostBudget, type CostBudgetDecision } from "../accounts/cost-budget.js"
import {
  runCommand as defaultRunCommand,
  loadAllowlist,
  makeCwdAnchor,
} from "../command-tools.js"
import type { RunCommandInput, ExecuteResult } from "../command-tools.js"
import {
  describeGateRefusal,
  isShellGateExecAllowed,
  loadAllowlistEntries,
  resolveShellGateExec,
} from "../command-allowlist.js"
import { resolveAccessProfileAuth } from "../spawn/session-spawn.js"
import type { RouteSpec } from "../config/session-config.js"
import type { ResolvedAuthSpec } from "../config/spawn-defaults.js"
import { stripAnsi } from "../agent-tools.js"

// ── Public types ─────────────────────────────────────────────────────

export interface ShellGateSpec {
  command: string
  args?: string[]
  /** Working directory for the gate command. Defaults to the watched
   *  session's own cwd (trusted as-is — it was already an explicit,
   *  vetted choice made at `agent_start` time). When given explicitly,
   *  anchored to that session's cwd (not the daemon's boot workspace)
   *  so a stray/injected value can't escape it. */
  cwd?: string
  timeoutMs?: number
}

/**
 * Judge-agent gate (WP7). Instead of a shell command, the gate spawns a
 * short-lived LLM agent (via the daemon's `resolveAgentAdapter`), prompts it
 * with `prompt` (+ a minimal context tail of the watched session output, if
 * readable), waits for its turn to end, reads the final reply and parses a
 * verdict line (`VERDICT: PASS` / `VERDICT: FAIL`, last occurrence,
 * case-insensitive). PASS = gate pass (exit 0 equivalent), FAIL = gate fail
 * (→ the existing nudge/escalate path). Fail-safe: a judge timeout OR an
 * unparseable reply is treated as FAIL. The judge session is always killed
 * when the gate settles (success or failure).
 */
export interface JudgeGateSpec {
  judge: {
    /** Harness slug used to spawn the judge (e.g. "claude-code"). One of
     *  `harness` / `adapter` is required; `attachPolicy` mirrors the
     *  resolved slug into both. */
    harness?: string
    /** @deprecated Alias of `harness`; removed in the next major of @agentproto/runtime. */
    adapter?: string
    /** Optional model identifier forwarded to the adapter. */
    model?: string
    /** The rubric / instructions for the judge. The supervisor appends a
     *  fixed instruction to end the reply with `VERDICT: PASS` or
     *  `VERDICT: FAIL`. */
    prompt: string
    /** Max wall-clock for the judge turn before it is killed + FAIL.
     *  Default 120_000ms. */
    timeoutMs?: number
    /**
     * Named billing credential to pin the judge spawn to (WP-D) — resolved
     * via `resolveAccessProfileAuth` (the same profile → credential chain
     * `agent_start`'s `access.profileRef` uses) and forwarded to the judge's
     * `startSession({auth})`. Omitted ⇒ today's behaviour: the judge spawns
     * on whatever the daemon's default/ambient wallet resolves to for
     * `adapter`. This is a single EXPLICIT pin, not a ranked list with
     * automatic fail-over across profiles — see `runJudge`'s doc for why a
     * wallet LADDER is out of scope here. An unresolvable profile fails the
     * gate (fail-safe FAIL), same as any other judge-spawn failure.
     */
    access?: { profileRef?: string; profileRefs?: string[] }
    /** Decomposed route identity for the judge spawn (custom gateway /
     *  preset id) — same shape and forwarding as `agent_start`'s `route`.
     *  Only consulted together with `access.profileRef` (eligibility +
     *  `resolveAuthSpec`'s `routeGateway`); a bare `route` with no profile is
     *  NOT resolved (see `runJudge`'s doc) — the judge spawns on the
     *  adapter's ambient default in that case, same as omitting `route`. */
    route?: RouteSpec
    /** AIP-45 mode id forwarded to the judge's `startSession({mode})` (e.g.
     *  claude-code's `plan`/`bypass-permissions`). Forwarded as-is — the
     *  driver validates it against the adapter's manifest, same as any other
     *  spawn. */
    mode?: string
  }
}

/**
 * Windowed cost-budget gate (phase 4). Instead of a shell command or a judge
 * agent, the gate computes the ROLLING windowed spend for the budget's scope
 * (from durable usage snapshots via `collectSessionSnapshots` + `rollupUsage`)
 * and PASSES when spend is within `costBudget.maxCostUsd`, FAILS (→ the existing
 * emitFailed / policy:failed path) when it is over. DISTINCT from the scalar
 * `maxCostUsd` session-kill (`sessions.ts` turn-end): a tripped cost gate trips
 * a governance policy, it never kills the session. Best-effort: if the snapshots
 * can't be read, spend is treated as 0 (the gate passes) rather than throwing.
 */
export interface CostGateSpec {
  /** The windowed spend cap to evaluate — `{ maxCostUsd, window, scope }`. */
  costBudget: CostBudget
  /** Which session's spend surface the window is summed over. Defaults to the
   *  policy's representative watched session (group[0]). Set at auto-attach to
   *  the spawned session id so a profile-scoped budget resolves that session's
   *  `accessProfile.profileRef`. */
  sessionId?: string
}

/** A gate is a shell command (exit 0 = pass), a judge agent, or a cost budget. */
export type GateSpec = ShellGateSpec | JudgeGateSpec | CostGateSpec

/** Narrow a gate spec to the judge variant. */
function isJudgeGate(gate: GateSpec): gate is JudgeGateSpec {
  return typeof (gate as JudgeGateSpec).judge === "object"
}

/** Narrow a gate spec to the cost-budget variant. */
function isCostGate(gate: GateSpec): gate is CostGateSpec {
  return typeof (gate as CostGateSpec).costBudget === "object"
}

/** Discriminated outcome of `runShellGate` — mirrors the branches the
 *  turn-end policy gate has always handled (an allowlist miss or an exec
 *  exception are both hard, non-retryable failures; a completed run's exit
 *  code is the actual pass/fail signal), now shared with the pre-exec hook
 *  engine's `"gate"` action so both gates run through one execution path. */
export type ShellGateOutcome =
  | { kind: "ran"; exitCode: number; passed: boolean; result: ExecuteResult }
  | { kind: "not-allowlisted"; message: string }
  | { kind: "error"; message: string }

/**
 * Run a shell gate command: allowlist-check by basename (same allowlist as
 * `command_execute`; a whole shell line in `command` with no `args` runs as
 * `bash -c <line>`, see `resolveShellGateExec`), anchor `cwd` against `sessionCwd`, execute via
 * `runCommand` (default the host runner; injectable for tests), exit 0 =
 * pass. Shared by the completion-policy supervisor's turn-end gate (`runGate`
 * below) and the semantic hook engine's `"gate"` action (the `agent-prompt`
 * pre-exec seam in `sessions.ts`) — one execution path, one timeout/allowlist
 * implementation, rather than two bespoke ones.
 */
export async function runShellGate(
  gate: ShellGateSpec,
  opts: {
    /** Workspace root the allowlist (`.agentproto/allowed-commands.json`) is
     *  read from. */
    workspace: string
    /** Base directory `gate.cwd` (if given) is anchored against; also the
     *  cwd the command runs in when `gate.cwd` is absent. */
    sessionCwd: string
    /** Command runner override — used by tests to mock the subprocess. */
    runCommand?: (input: RunCommandInput) => Promise<ExecuteResult>
  },
): Promise<ShellGateOutcome> {
  const exec = opts.runCommand ?? defaultRunCommand
  try {
    const entries = await loadAllowlistEntries(opts.workspace)
    const resolvedCwd = gate.cwd ? makeCwdAnchor(opts.sessionCwd)(gate.cwd) : opts.sessionCwd
    const target = resolveShellGateExec(gate, resolvedCwd)
    if (!isShellGateExecAllowed(entries, target)) {
      return {
        kind: "not-allowlisted",
        message: describeGateRefusal("gate", basename(target.command), target.shellLine),
      }
    }
    const result = await exec({
      command: target.command,
      args: target.args,
      cwd: resolvedCwd,
      timeoutMs: gate.timeoutMs ?? 60_000,
    })
    return { kind: "ran", exitCode: result.exitCode, passed: result.exitCode === 0, result }
  } catch (err) {
    return { kind: "error", message: err instanceof Error ? err.message : String(err) }
  }
}

export interface OnFailSpec {
  /**
   * Message sent to the watched session via sendPrompt when the gate fails.
   * Use the placeholder {code} to embed the actual exit code.
   * Default: "Le gate a échoué (exit {code}). Corrige et termine jusqu'à ce qu'il passe."
   */
  nudge?: string
  /**
   * Maximum number of consecutive gate failures before transitioning to
   * blocked. Must be >= 1. Default: 2.
   */
  maxRetries?: number
}

export interface CommitSpec {
  /**
   * Explicit, literal paths to stage — workspace/cwd-relative. NEVER a glob,
   * NEVER `-A`/`--all`. Staged via `git add -- <paths>` (the `--` guards each
   * path from being parsed as a flag). An empty array is rejected at attach.
   */
  paths: string[]
  /** Commit message. Passed as a single `-m` argv value — no shell. */
  message: string
  /**
   * Human-in-the-loop gate before the commit actually runs. Default TRUE:
   * the green gate transitions to `awaiting-ack` + emits `policy:commit-ready`
   * and waits for `policy_ack`. Set false to commit directly at the green gate.
   */
  requireHumanAck?: boolean
}

export interface AttachPolicyInput {
  /**
   * Session id whose turn-end triggers the policy (single-session / legacy
   * form). Equivalent to `sessionIds: [sessionId]`. Provide this OR
   * `sessionIds`; if both are given, `sessionIds` wins.
   */
  sessionId?: string
  /**
   * Fan-in group (WP4): the gate runs once, only after EVERY listed session
   * has finished its turn (turn-end or exit). Supersedes `sessionId` when
   * present and non-empty. A single-element array behaves like `sessionId`.
   */
  sessionIds?: string[]
  /**
   * Optional gate. Absent → always pass immediately. Either a shell gate
   * (exit 0 = pass) or a judge-agent gate (WP7: `{ judge: {...} }`).
   */
  gate?: GateSpec
  /**
   * Action on a GREEN gate. "emit" (WP1) emits policy:passed. "commit" (WP5)
   * stages explicit paths and commits on the host — see `commit`.
   */
  then: "emit" | "commit"
  /** Required when then === "commit". Ignored otherwise. */
  commit?: CommitSpec
  /**
   * What to do when the gate fails (WP2). Absent → immediately blocked
   * (WP1 behaviour). Present → re-prompt the session up to maxRetries
   * times before blocking; the session must still be running to nudge.
   */
  onFail?: OnFailSpec
  /**
   * DAG chaining (WP6). When this policy reaches `done`, the supervisor
   * automatically attaches `next` as a fresh completion policy. `next` is a
   * full AttachPolicyInput (recursive — it may declare its own `next`), and it
   * carries the session(s) it watches in its own spec. Chaining only attaches
   * policies onto already-running sessions; it never spawns new sessions.
   */
  next?: AttachPolicyInput
}

export type PolicyRunStatus =
  | "watching"
  | "queued"
  | "gating"
  | "acting"
  | "nudging"
  | "awaiting-ack"
  | "done"
  | "blocked"
  | "cancelled"

export interface PolicyRunState {
  policyId: string
  /** Representative session id (the fan-in group's first member, group[0]).
   *  Carried on policy:passed / policy:failed events. */
  sessionId: string
  /** The full fan-in group being watched. Always present; a length-1 group is
   *  the legacy single-session form. */
  sessionIds: string[]
  /** Sessions in the group that have NOT yet finished their turn. The gate
   *  fires once this set empties. Idempotent: a member is removed on its first
   *  turn-end/exit; repeats are no-ops. Reset to the full group on each nudge. */
  pending: string[]
  status: PolicyRunStatus
  /** Number of nudges sent so far (incremented after each nudge round). */
  retries: number
  startedAt: string
  endedAt?: string
  /**
   * Result of the most recent gate run. `kind` distinguishes what produced
   * it — `stdout`/`stderr` (truncated) are only populated for a shell gate;
   * a judge gate only ever sets `exitCode`/`at` here (its actual verdict
   * lives in `verdict` below). Consulted by a SIBLING judge gate watching
   * an overlapping session set (see `findRecentMachineGateResult`) so it
   * cannot render a verdict blind to an already-known machine result —
   * see that function's doc for the incident this closes.
   */
  lastGate?: {
    exitCode: number
    at: string
    kind?: "shell" | "judge" | "cost"
    /** Shell gates only: the command line that ran (command + args). */
    command?: string
    stdout?: string
    stderr?: string
  }
  /**
   * Structured judge-gate verdict (WP-D). Set when the gate is a judge gate
   * (`JudgeGateSpec`) and the judge's reply parsed — either a structured JSON
   * block or, lacking one, the plain `VERDICT: PASS|FAIL` text line (in which
   * case only `decision` is populated). Absent for shell/cost gates, and for
   * a judge gate whose reply was wholly unparseable (fail-safe FAIL — see
   * `state.error` for why). Overwritten (not merged) on every gate run, so a
   * nudge-and-retry round never carries a stale verdict forward.
   */
  verdict?: JudgeVerdict
  /**
   * The exact commit prepared at the green gate (WP5). Set when entering
   * `awaiting-ack` (or just before a direct commit) so that an ack arriving
   * after a daemon restart commits the same paths/message in the same cwd,
   * independent of whether the watched session still exists.
   */
  commitPlan?: { paths: string[]; message: string; cwd: string }
  /** The resulting commit sha once `then:"commit"` has committed. */
  commitSha?: string
  /**
   * DAG chaining (WP6): the policyId of the child policy attached when this
   * policy reached `done`. Set exactly once (idempotent chaining guard).
   */
  nextPolicyId?: string
  error?: string
}

/**
 * Does `policy` watch `sessionId`? True when the id is the representative
 * `sessionId` or appears anywhere in the fan-in `sessionIds` group — the two
 * ways `AttachPolicyInput` can name a session.
 *
 * This is the reverse of the policy→session link, and it is deliberately
 * computed on demand over `list()` rather than persisted: a session→policy
 * index in policies.json (or a `policies` field on the session record) would
 * be a second source of truth to keep in sync across attach, fan-in nudges,
 * `next` chaining, and snapshot reload. A filtered pass is O(policies) on a
 * set the daemon already holds in memory.
 */
export function policyWatchesSession(policy: PolicyRunState, sessionId: string): boolean {
  // `?.`: a state rehydrated from a pre-fan-in snapshot may lack `sessionIds`
  // despite the type; one such row must not throw for every caller.
  return policy.sessionId === sessionId || (policy.sessionIds?.includes(sessionId) ?? false)
}

export interface CompletionPolicySupervisor {
  /**
   * Attach a completion policy to an already-running session.
   * Returns immediately with the initial (watching) state.
   * The state machine runs in the background.
   */
  attach(input: AttachPolicyInput): PolicyRunState
  getStatus(policyId: string): PolicyRunState | undefined
  cancel(policyId: string): void
  /**
   * Human acknowledgement for a `then:"commit"` policy parked in
   * `awaiting-ack` (WP5). `approve:true` runs the prepared commit (→ done,
   * emits policy:committed); `approve:false` cancels it (no commit). No-op on
   * any other state. Returns the (possibly updated) state.
   */
  ack(policyId: string, approve: boolean): Promise<PolicyRunState | undefined>
  list(): PolicyRunState[]
  /**
   * Subscribe to policy settlements — fired whenever a policy transitions
   * into a terminal state (done / blocked / cancelled) OR into awaiting-ack.
   * Used by the `/policies/:id/wait` long-poll to block until a policy
   * resolves without reimplementing the state machine's event surface.
   * Returns an unsubscribe fn. The callback receives the policyId; read
   * the full state via `getStatus(policyId)`.
   */
  onSettle(cb: (policyId: string) => void): () => void
  /**
   * Sync flush of the policy snapshot to disk. Call from the daemon
   * stop() path — mirrors sessions.shutdown().
   */
  shutdown(): void
}

// ── Internal ─────────────────────────────────────────────────────────

/** A completed MACHINE (shell/cost) gate result, as surfaced to a sibling judge gate. */
interface MachineGateResult {
  policyId: string
  kind: "shell" | "cost"
  exitCode: number
  at: string
  stdout?: string
  stderr?: string
}

interface RunEntry {
  input: AttachPolicyInput
  /** Resolved fan-in group (deduped, order-preserved). group[0] is the repr. */
  group: string[]
  /** Live idempotent set of sessions still awaited. Mirrored to state.pending. */
  pending: Set<string>
  state: PolicyRunState
  unsubscribes: Array<() => void>
  cancelled: boolean
  /** Per-entry gate runner, set by armEntry; invoked by the concurrency-cap
   *  queue pump (WP6) when a slot frees. */
  runGate?: () => Promise<void>
}

/**
 * Resolve the watched group from an attach input. `sessionIds` (when present
 * and non-empty) wins over the legacy `sessionId`. Deduped, order-preserved.
 * Throws if neither yields a session id.
 */
function resolveGroup(input: AttachPolicyInput): string[] {
  const raw =
    input.sessionIds && input.sessionIds.length > 0
      ? input.sessionIds
      : input.sessionId
        ? [input.sessionId]
        : []
  const group = Array.from(new Set(raw))
  if (group.length === 0) {
    throw new Error("policy_attach requires sessionId or a non-empty sessionIds")
  }
  return group
}

/** Persisted envelope written to policies.json. */
interface PolicySnapshot {
  savedAt: string
  policies: Array<{ input: AttachPolicyInput; state: PolicyRunState }>
}

const DEFAULT_NUDGE_TEMPLATE =
  "Le gate a échoué (exit {code}). Corrige et termine jusqu'à ce qu'il passe."
const DEFAULT_MAX_RETRIES = 2
/** Judge-gate (WP7) wall-clock default before timeout → kill + FAIL. */
const DEFAULT_JUDGE_TIMEOUT_MS = 120_000
/** Cap on `lastGate.stdout`/`.stderr` kept for sibling-judge context + persistence. */
const GATE_OUTPUT_CONTEXT_CHARS = 4000

/** Tail-truncate a shell gate's stdout/stderr before it's persisted/forwarded. */
function truncateForContext(text: string): string {
  return text.length > GATE_OUTPUT_CONTEXT_CHARS
    ? `…(truncated)…\n${text.slice(-GATE_OUTPUT_CONTEXT_CHARS)}`
    : text
}
/**
 * Fixed instruction appended to the judge prompt so its verdict is parseable.
 * The `VERDICT:` line stays MANDATORY (WP7's original contract, and the
 * fail-safe anchor: `parseVerdict` below is the last line of defense when a
 * structured block is absent or malformed). The fenced JSON block is
 * OPTIONAL and additive (WP-D) — a judge/model that doesn't know about it
 * still produces a fully working plain-text verdict, unchanged from before.
 */
const JUDGE_VERDICT_INSTRUCTION =
  "\n\nWhen you are done, end your reply with a single line containing exactly " +
  "`VERDICT: PASS` (if the criteria are met) or `VERDICT: FAIL` (if not). " +
  "Optionally, immediately before that line, you may include a fenced JSON " +
  "block with more detail — a decision plus an optional summary and findings:\n" +
  "```json\n" +
  '{"decision": "PASS", "summary": "...", "findings": [{"severity": "high", "file": "path/to/file", "note": "..."}]}\n' +
  "```\n" +
  '`decision` must be exactly "PASS" or "FAIL" and must match the VERDICT line. ' +
  "Do not write anything after the VERDICT line."
/**
 * Parse the judge verdict from its final reply. Scans for `VERDICT: PASS|FAIL`
 * (case-insensitive) and returns the LAST occurrence. Returns null when no
 * verdict line is present → caller treats as FAIL (fail-safe).
 */
function parseVerdict(text: string): "PASS" | "FAIL" | null {
  const re = /VERDICT:\s*(PASS|FAIL)/gi
  let last: "PASS" | "FAIL" | null = null
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    last = m[1]!.toUpperCase() as "PASS" | "FAIL"
  }
  return last
}

/** The fixed severity vocabulary a judge's JSON verdict may use. */
const KNOWN_SEVERITIES = new Set<VerdictSeverity>([
  "info",
  "low",
  "medium",
  "high",
  "critical",
])
/** An unrecognized/missing severity collapses to "medium" — a visible,
 *  neutral default rather than silently dropping the finding or guessing an
 *  extreme the judge never actually said. */
function coerceSeverity(v: unknown): VerdictSeverity {
  return typeof v === "string" && KNOWN_SEVERITIES.has(v as VerdictSeverity)
    ? (v as VerdictSeverity)
    : "medium"
}

/**
 * Parse a structured JSON verdict from the judge's reply (WP-D). Looks for
 * fenced ` ```json ... ``` ` blocks first (the documented, robust form —
 * handles multi-line `findings` arrays); if none are present, falls back to
 * the last bare `{...}` object that mentions `"decision"` (best-effort only:
 * a flat-object regex, so it won't reliably capture a bare-object `findings`
 * array with its own nested braces — the fenced form is what the instruction
 * asks for precisely to avoid that). Tries candidates from LAST to FIRST
 * (mirrors `parseVerdict`'s "last occurrence wins" semantics — a judge
 * revising itself mid-reply is trusted on its final word) and returns the
 * first one that parses to a valid `{decision: "PASS"|"FAIL"}` shape. Returns
 * null when nothing validates — caller falls back to `parseVerdict`.
 */
function parseJsonVerdict(text: string): JudgeVerdict | null {
  const candidates: string[] = []
  const fenceRe = /```json\s*([\s\S]*?)```/gi
  let fm: RegExpExecArray | null
  while ((fm = fenceRe.exec(text)) !== null) candidates.push(fm[1]!)
  if (candidates.length === 0) {
    const bareRe = /\{[^{}]*"decision"[^{}]*\}/gi
    let bm: RegExpExecArray | null
    while ((bm = bareRe.exec(text)) !== null) candidates.push(bm[0]!)
  }
  for (let i = candidates.length - 1; i >= 0; i--) {
    let parsed: unknown
    try {
      parsed = JSON.parse(candidates[i]!.trim())
    } catch {
      continue
    }
    if (typeof parsed !== "object" || parsed === null) continue
    const decision = (parsed as Record<string, unknown>).decision
    if (decision !== "PASS" && decision !== "FAIL") continue
    const verdict: JudgeVerdict = { decision }
    const summary = (parsed as Record<string, unknown>).summary
    if (typeof summary === "string") verdict.summary = summary
    const findings = (parsed as Record<string, unknown>).findings
    if (Array.isArray(findings)) {
      verdict.findings = findings
        .filter((f): f is Record<string, unknown> => typeof f === "object" && f !== null)
        .map(f => ({
          severity: coerceSeverity(f.severity),
          ...(typeof f.file === "string" ? { file: f.file } : {}),
          note: typeof f.note === "string" ? f.note : "",
        }))
    }
    return verdict
  }
  return null
}
const PERSIST_DEBOUNCE_MS = 1_500
/** Daemon-wide default cap on policies concurrently in gating/acting (WP6). */
const DEFAULT_CONCURRENCY_CAP = 8

export const POLICIES_FILE_PATH = (): string =>
  resolve(agentprotoHome(), "policies.json")

// ── Factory ──────────────────────────────────────────────────────────

export function createCompletionPolicySupervisor(opts: {
  registry: SessionsRegistry
  sessionEvents: SessionEventBus
  workspace: string
  /** Override the persist path — used in tests to avoid touching ~/.agentproto. */
  persistPath?: string
  /** Disable persistence entirely (e.g. for unit tests that don't need it). */
  persist?: boolean
  /**
   * Inject the command runner — used by tests to mock git (gate + commit) so
   * no real subprocess/commit runs. Defaults to the host runCommand.
   */
  runCommand?: (input: RunCommandInput) => Promise<ExecuteResult>
  /**
   * Daemon-wide cap on policies concurrently in gating/acting (WP6). Excess
   * triggered policies queue (FIFO) until a slot frees. Default 8. Values < 1
   * are clamped to 1.
   */
  concurrencyCap?: number
  /**
   * Adapter resolver used to spawn a judge agent for a judge-gate (WP7).
   * Same resolver the daemon passes to `agent_start`. When absent, a
   * judge-gate fails fail-safe (FAIL) with a clear reason — shell gates are
   * unaffected.
   */
  resolveAgentAdapter?: AgentAdapterResolver
}): CompletionPolicySupervisor {
  const { registry, sessionEvents, workspace, resolveAgentAdapter } = opts
  const exec = opts.runCommand ?? defaultRunCommand
  const persistPath = opts.persistPath ?? POLICIES_FILE_PATH()
  const cap = Math.max(1, opts.concurrencyCap ?? DEFAULT_CONCURRENCY_CAP)
  /** FIFO queue of entries whose trigger fired while the cap was saturated. */
  const gateQueue: RunEntry[] = []
  // Default false: WP1/WP2 tests (no opts.persist, no opts.persistPath)
  // don't touch ~/.agentproto. Set opts.persist:true in production
  // (createGateway) or supply persistPath to implicitly enable it.
  const persist = opts.persist ?? (opts.persistPath !== undefined)
  const runs = new Map<string, RunEntry>()
  let persistTimer: ReturnType<typeof setTimeout> | null = null
  let shutdownDone = false

  // ── settlement listeners (for /policies/:id/wait long-poll) ──────

  /**
   * Listeners fired whenever a policy reaches a terminal state (done /
   * blocked / cancelled) or parks in awaiting-ack. The HTTP long-poll
   * `GET /policies/:id/wait` subscribes here to block until a policy
   * resolves, mirroring the MCP `policy_status` semantics but as a
   * blocking call. Some transitions (cancel(), ack(false), single-session
   * exit) emit no SessionEventBus event, so this hook is the single
   * reliable signal — see `notifySettled`.
   */
  const settleListeners = new Set<(policyId: string) => void>()
  const notifySettled = (policyId: string): void => {
    for (const cb of settleListeners) {
      try {
        cb(policyId)
      } catch (err) {
        console.warn(
          `[supervisor] onSettle listener threw: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
  }

  // ── persistence helpers ──────────────────────────────────────────

  const buildSnapshot = (): PolicySnapshot => ({
    savedAt: new Date().toISOString(),
    policies: Array.from(runs.values()).map(e => ({
      input: e.input,
      state: e.state,
    })),
  })

  const schedulePersist = (): void => {
    if (!persist) return
    if (persistTimer) clearTimeout(persistTimer)
    persistTimer = setTimeout(() => {
      void (async () => {
        try {
          const snap = buildSnapshot()
          await fsp.mkdir(dirname(persistPath), { recursive: true })
          await fsp.writeFile(
            persistPath,
            JSON.stringify(snap, null, 2) + "\n",
          )
        } catch (err) {
          console.warn(
            `[supervisor] persist failed: ${err instanceof Error ? err.message : String(err)}`,
          )
        }
      })()
    }, PERSIST_DEBOUNCE_MS)
  }

  // ── concurrency cap (WP6) ────────────────────────────────────────

  /** Policies currently holding a slot — i.e. in gating or acting. */
  const countActive = (): number => {
    let n = 0
    for (const e of runs.values()) {
      if (e.state.status === "gating" || e.state.status === "acting") n++
    }
    return n
  }

  /**
   * Release-time pump: while there is a free slot, dequeue the oldest queued
   * entry and run its gate. A dequeued entry is flipped back to `watching` so
   * its runGate() guard passes; runGate() then synchronously sets `gating`
   * (before its first await), so the loop's next countActive() sees the slot
   * taken — no over-admission. Cancelled / no-longer-queued entries are skipped.
   */
  const pumpQueue = (): void => {
    while (gateQueue.length > 0 && countActive() < cap) {
      const entry = gateQueue.shift()!
      if (entry.cancelled || entry.state.status !== "queued") continue
      entry.state.status = "watching"
      schedulePersist()
      void entry.runGate?.()
    }
  }

  // ── DAG chaining (WP6) ───────────────────────────────────────────

  /**
   * When `entry` reaches `done`, attach its `next` policy (if any) onto the
   * session(s) named in the `next` spec. Idempotent: a parent that already
   * carries a `nextPolicyId` never re-chains, so a re-armed or re-acked parent
   * after a restart won't double-attach the child.
   */
  const maybeChain = (entry: RunEntry): void => {
    const next = entry.input.next
    if (!next) return
    if (entry.state.nextPolicyId) return
    try {
      const child = attachPolicy(next)
      entry.state.nextPolicyId = child.policyId
      schedulePersist()
    } catch (err) {
      entry.state.error = `next chain failed: ${err instanceof Error ? err.message : String(err)}`
      schedulePersist()
    }
  }

  // ── commit action (WP5) ──────────────────────────────────────────

  /**
   * Stage explicit paths and commit on the host. Fixed argv, shell:false:
   *   git add -- <paths...>      (the `--` guards paths from flag-parsing)
   *   git commit -m <message>    (message is one argv value, never a shell str)
   *   git rev-parse HEAD         (read back the sha)
   * No `-A`, no glob, no push, no --force, no branch switch — the commit lands
   * on whatever branch the cwd is already on. "nothing to commit" → success.
   */
  async function performCommit(plan: {
    paths: string[]
    message: string
    cwd: string
  }): Promise<{ sha: string } | { error: string }> {
    if (plan.paths.length === 0) {
      return { error: "commit requires a non-empty paths[]" }
    }
    // Defensive: argv-only, but still refuse blatantly unsafe path entries.
    if (plan.paths.some(p => typeof p !== "string" || p.length === 0)) {
      return { error: "commit paths must be non-empty strings" }
    }

    const allowlist = await loadAllowlist(workspace)
    if (!allowlist.has("git")) {
      return { error: "commit command 'git' not in allowlist" }
    }

    const add = await exec({
      command: "git",
      args: ["add", "--", ...plan.paths],
      cwd: plan.cwd,
      timeoutMs: 60_000,
    })
    if (add.exitCode !== 0) {
      return { error: `git add failed (exit ${add.exitCode}): ${add.stderr.trim()}` }
    }

    const commit = await exec({
      command: "git",
      args: ["commit", "-m", plan.message],
      cwd: plan.cwd,
      timeoutMs: 60_000,
    })
    // "nothing to commit" is success — a re-armed policy after a crash may find
    // the tree already committed (design §5.4).
    const out = `${commit.stdout}\n${commit.stderr}`
    const nothingToCommit = /nothing to commit|no changes added|nothing added to commit/i.test(out)
    if (commit.exitCode !== 0 && !nothingToCommit) {
      return { error: `git commit failed (exit ${commit.exitCode}): ${commit.stderr.trim()}` }
    }

    const head = await exec({
      command: "git",
      args: ["rev-parse", "HEAD"],
      cwd: plan.cwd,
      timeoutMs: 30_000,
    })
    if (head.exitCode !== 0) {
      return { error: `git rev-parse HEAD failed (exit ${head.exitCode}): ${head.stderr.trim()}` }
    }
    return { sha: head.stdout.trim() }
  }

  /**
   * Run the prepared commit for `entry` and settle its state. Does NOT touch
   * bus subscriptions (callers handle that). Used by both the direct-commit
   * path and the ack-approve path.
   */
  async function finishCommit(entry: RunEntry): Promise<void> {
    const state = entry.state
    const repr = entry.group[0]!
    const plan = state.commitPlan
    if (!plan) {
      state.status = "blocked"
      state.error = "no commit plan"
      state.endedAt = new Date().toISOString()
      sessionEvents.emit({
        type: "policy:failed",
        policyId: state.policyId,
        sessionId: repr,
        ts: new Date().toISOString(),
      })
      schedulePersist()
      notifySettled(state.policyId)
      return
    }

    const result = await performCommit(plan)
    if ("error" in result) {
      state.status = "blocked"
      state.error = result.error
      state.endedAt = new Date().toISOString()
      sessionEvents.emit({
        type: "policy:failed",
        policyId: state.policyId,
        sessionId: repr,
        ts: new Date().toISOString(),
      })
      schedulePersist()
      notifySettled(state.policyId)
      pumpQueue() // WP6: release the slot this commit held
      return
    }

    state.commitSha = result.sha
    state.status = "done"
    state.endedAt = new Date().toISOString()
    sessionEvents.emit({
      type: "policy:committed",
      policyId: state.policyId,
      sessionId: repr,
      sha: result.sha,
      paths: plan.paths,
      message: plan.message,
      ts: new Date().toISOString(),
    })
    schedulePersist()
    maybeChain(entry) // WP6: attach `next` now that this policy is done
    pumpQueue() // WP6: release the slot this commit held
    notifySettled(state.policyId)
  }

  // ── judge ground-truth cross-check ────────────────────────────────

  /**
   * Find the most recently completed MACHINE gate (shell or cost — never
   * another judge) run on a policy that watches at least one session in
   * common with `self`. Covers both ways a judge gate can end up reviewing
   * work a machine check already scored:
   *
   *   - DAG-chained (`next`): the parent that chained onto this judge gate
   *     is still sitting in `runs` once it reaches `done` — nothing evicts
   *     a settled entry — so it is found here like any other sibling.
   *   - Independently attached: two separate `policy_attach` calls watching
   *     the SAME session (e.g. a shell test-gate and a judge review-gate
   *     both firing off the session's turn-end) with no `next` relationship
   *     at all.
   *
   * This is the direct structural fix for the incident this file's header
   * references: a gate.mjs review agent rendered "no regressions, tests
   * pass" three lines below its OWN gate's "18 failed" — because that
   * already-computed result was never handed to the reviewer's prompt. The
   * judge-gate primitive has the same shape of gap: `runJudge` built its
   * context solely from the watched session's own output tail, never from
   * a sibling policy's `state.lastGate`. See `runJudge`'s use of this.
   *
   * Deliberately returns only the most recent result (by `lastGate.at`), not
   * every sibling's history — an older, already-superseded failure (e.g.
   * tests were fixed and re-ran green since) shouldn't keep haunting later
   * judge runs.
   */
  function findRecentMachineGateResult(self: RunEntry): MachineGateResult | undefined {
    let best: MachineGateResult | undefined
    for (const other of runs.values()) {
      if (other === self) continue
      const lastGate = other.state.lastGate
      if (!lastGate) continue
      if (lastGate.kind !== "shell" && lastGate.kind !== "cost") continue
      if (!other.group.some(id => self.group.includes(id))) continue
      if (best && lastGate.at <= best.at) continue
      best = {
        policyId: other.state.policyId,
        kind: lastGate.kind,
        exitCode: lastGate.exitCode,
        at: lastGate.at,
        ...(lastGate.stdout ? { stdout: lastGate.stdout } : {}),
        ...(lastGate.stderr ? { stderr: lastGate.stderr } : {}),
      }
    }
    return best
  }

  // ── arm logic (shared by attach() and reload) ────────────────────

  /**
   * Set up bus subscriptions for a run entry. Called both when
   * attaching a fresh policy and when re-arming after reload.
   * The caller is responsible for inserting the entry into `runs`.
   */
  function armEntry(entry: RunEntry): void {
    const { input, state, unsubscribes } = entry
    const group = entry.group
    // Representative session id used for cwd resolution and event payloads.
    // group is guaranteed non-empty by resolveGroup.
    const repr = group[0]!

    // Keep the serializable mirror (state.pending) in sync with the live set.
    const syncPending = () => {
      state.pending = Array.from(entry.pending)
    }

    let settled = false
    const cleanup = () => {
      if (settled) return
      settled = true
      for (const u of unsubscribes) u()
      unsubscribes.length = 0
    }

    const emitFailed = (exitCode: number | undefined, error?: string) => {
      if (error) state.error = error
      state.status = "blocked"
      state.endedAt = new Date().toISOString()
      sessionEvents.emit({
        type: "policy:failed",
        policyId: state.policyId,
        sessionId: repr,
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(state.verdict ? { verdict: state.verdict } : {}),
        ts: new Date().toISOString(),
      })
      schedulePersist()
      cleanup()
      pumpQueue() // WP6: release the slot (if any) this run held
      notifySettled(state.policyId)
    }

    const act = async (passed: boolean, exitCode: number) => {
      if (entry.cancelled) return
      state.status = "acting"
      schedulePersist()

      if (passed) {
        // WP5: commit action. Prepare the plan in the watched session's cwd.
        if (input.then === "commit") {
          const commit = input.commit!
          // The watched session's own cwd is already a vetted, explicit
          // choice made at agent_start time — trust it as-is rather than
          // re-anchoring it to the daemon's own boot workspace, which
          // would reject any session spawned in a sibling worktree.
          const cwd = registry.get(repr)?.cwd ?? workspace
          state.commitPlan = {
            paths: commit.paths,
            message: commit.message,
            cwd,
          }
          const requireAck = commit.requireHumanAck !== false // default true
          if (requireAck) {
            // Don't commit yet — park in awaiting-ack and surface the plan.
            state.status = "awaiting-ack"
            schedulePersist()
            sessionEvents.emit({
              type: "policy:commit-ready",
              policyId: state.policyId,
              sessionId: repr,
              paths: commit.paths,
              message: commit.message,
              ts: new Date().toISOString(),
            })
            // Stop watching the bus; policy_ack drives the rest. The entry
            // stays in `runs` so ack() can find it.
            cleanup()
            pumpQueue() // WP6: parked awaiting ack — release the slot
            notifySettled(state.policyId)
            return
          }
          // Unattended commit — run it directly at the green gate.
          // finishCommit handles maybeChain + pumpQueue on settle.
          await finishCommit(entry)
          cleanup()
          return
        }

        // then === "emit" (WP1)
        sessionEvents.emit({
          type: "policy:passed",
          policyId: state.policyId,
          sessionId: repr,
          ...(state.verdict ? { verdict: state.verdict } : {}),
          ts: new Date().toISOString(),
        })
        state.status = "done"
        state.endedAt = new Date().toISOString()
        schedulePersist()
        cleanup()
        maybeChain(entry) // WP6: attach `next` now that this policy is done
        pumpQueue() // WP6: release the slot this run held
        notifySettled(state.policyId)
        return
      }

      // Gate failed — attempt bounded nudge if configured (WP2).
      if (input.onFail !== undefined) {
        const maxRetries = input.onFail.maxRetries ?? DEFAULT_MAX_RETRIES
        if (state.retries < maxRetries) {
          // Nudge every still-running member of the group (fan-in: WP4).
          const running = group.filter(
            id => registry.get(id)?.status === "running",
          )
          if (running.length > 0) {
            const template = input.onFail.nudge ?? DEFAULT_NUDGE_TEMPLATE
            const nudgeMsg = template.replace("{code}", String(exitCode))
            state.status = "nudging"
            schedulePersist()
            try {
              for (const id of running) {
                await registry.sendPrompt(id, nudgeMsg)
              }
            } catch {
              emitFailed(exitCode, "nudge prompt delivery failed")
              return
            }
            state.retries++
            // Reset the fan-in set to the full group and return to watching —
            // bus subscriptions remain active; the gate fires again only once
            // every member has finished another turn.
            entry.pending = new Set(group)
            syncPending()
            state.status = "watching"
            schedulePersist()
            pumpQueue() // WP6: nudged back to watching — release the slot
            return
          }
        }
      }

      // No nudge configured, no running member, or retries exhausted → block
      emitFailed(exitCode)
    }

    /**
     * Read the recent ring-buffer tail of a session (best-effort) — used to
     * give the judge a minimal context of the watched session's output. Mirrors
     * agent_output: attach captures the backfill synchronously, then
     * unsubscribe. Returns "" when the session/attach is unavailable.
     */
    const readTail = (sessionId: string, lastN: number): string => {
      const lines: string[] = []
      let unsub: (() => void) | null = null
      try {
        unsub = registry.attach(sessionId, line => {
          lines.push(line)
        })
      } catch {
        return ""
      }
      if (unsub) unsub()
      return lines.slice(-lastN).map(stripAnsi).join("\n").trim()
    }

    /**
     * WP7: run a judge-agent gate. Spawns a short-lived agent via
     * resolveAgentAdapter, prompts it with the rubric (+ a minimal context tail),
     * waits for its turn-end (or a timeout), parses VERDICT: PASS/FAIL from the
     * final reply, and ALWAYS kills the judge session before returning.
     * Fail-safe: no resolver / spawn failure / timeout / unparseable → FAIL.
     * The judge runs while this policy holds its `gating` slot, so it is already
     * accounted for in the WP6 concurrency cap.
     *
     * WP-D: `spec.access.profileRef` pins the judge spawn to a named billing
     * profile — resolved via `resolveAccessProfileAuth` (the SAME
     * profile→credential chain `agent_start`'s `access.profileRef` uses) —
     * instead of the daemon's default/ambient wallet, so a rate-limited or
     * revoked default doesn't turn EVERY judge gate in the daemon into a
     * fail-safe FAIL. `spec.route` is consulted only alongside a profile
     * (eligibility + `resolveAuthSpec`'s `routeGateway`); a bare `route` with
     * no profile is ignored — replicating `spawnAgentSession`'s much larger
     * ambient-default-plus-pinned-route provider-derivation chain for a gate
     * that never asked for an explicit profile isn't worth the surface.
     * `spec.mode` forwards straight to `startSession({mode})`, same as any
     * spawn. A ranked, automatically-fail-over WALLET LADDER across several
     * profiles is explicitly OUT of scope: this is one explicit pin per gate
     * run, no retry-on-a-different-profile — a real ladder needs its own
     * ordering/backoff/observability this WP doesn't attempt. The seam is
     * clean for it, though: `access`/`route` already carry the exact shape
     * `agent_start` uses, so a future ladder is an additive
     * `access: {profileRef} | {ladder: string[]}` widening, not a rewrite.
     */
    const runJudge = async (
      spec: JudgeGateSpec["judge"],
    ): Promise<{ passed: boolean; exitCode: number; reason?: string; verdict?: JudgeVerdict }> => {
      if (!resolveAgentAdapter) {
        return { passed: false, exitCode: 1, reason: "judge gate not enabled (no adapter resolver)" }
      }
      const judgeHarness = spec.harness ?? spec.adapter ?? ""
      let resolved
      try {
        resolved = removedHarnessMessage(judgeHarness) ? null : await resolveAgentAdapter(judgeHarness)
      } catch (err) {
        return { passed: false, exitCode: 1, reason: `judge adapter resolve failed: ${err instanceof Error ? err.message : String(err)}` }
      }
      if (!resolved) {
        return { passed: false, exitCode: 1, reason: removedHarnessMessage(judgeHarness) ?? `judge harness '${judgeHarness}' not found` }
      }

      // WP-D: resolve the judge's own billing pin, if requested. Failure here
      // is fail-safe FAIL, same as any other judge-spawn failure below.
      let judgeAuth: ResolvedAuthSpec | undefined
      if (spec.access?.profileRef || spec.access?.profileRefs?.length) {
        const authResult = await resolveAccessProfileAuth({
          adapter: judgeHarness,
          ...(spec.access?.profileRef ? { profileRef: spec.access.profileRef } : {}),
          ...(spec.access?.profileRefs?.length ? { profileRefs: spec.access.profileRefs } : {}),
          authDescriptor: resolved.authDescriptor,
          route: spec.route,
          model: spec.model,
          defaultModel: resolved.defaultModel,
        })
        if (!authResult.ok) return { passed: false, exitCode: 1, reason: `judge access profile: ${authResult.message}` }
        if (authResult.warning !== undefined) console.warn(`[supervisor] judge: ${authResult.warning}`)
        judgeAuth = authResult.authSpec
      }

      // Same trust rationale as the commit-plan cwd above: the watched
      // session's own cwd was already vetted at spawn time.
      const cwd = registry.get(repr)?.cwd ?? workspace
      const timeoutMs = spec.timeoutMs ?? DEFAULT_JUDGE_TIMEOUT_MS

      // Minimal context: the tail of each watched session's output, if readable.
      const contextBlocks = group
        .map(id => {
          const tail = readTail(id, 60)
          return tail ? `--- output of session ${id} ---\n${tail}` : ""
        })
        .filter(Boolean)
      const context = contextBlocks.length > 0
        ? `\n\nContext — recent output of the watched session(s):\n${contextBlocks.join("\n\n")}`
        : ""

      // Ground-truth cross-check: a sibling policy (chained via `next` or
      // independently attached) may already have run a real shell/cost gate
      // against this same session. Surface its ACTUAL result so this judge
      // can't render a verdict that quietly contradicts an already-known
      // machine outcome — see `findRecentMachineGateResult`'s doc.
      const machineResult = findRecentMachineGateResult(entry)
      const groundTruth = machineResult
        ? `\n\nKnown machine result — a ${machineResult.kind} gate (policy ${machineResult.policyId}) ` +
          `already ran against this same session and produced exit code ${machineResult.exitCode} ` +
          `(${machineResult.exitCode === 0 ? "PASSED" : "FAILED"}).` +
          (machineResult.stdout ? `\nstdout:\n${machineResult.stdout}` : "") +
          (machineResult.stderr ? `\nstderr:\n${machineResult.stderr}` : "") +
          "\nThis is an actual measured result, not a claim to re-derive. If your own " +
          "assessment would contradict it (e.g. you were about to say tests/checks pass " +
          "while this shows a non-zero exit code), you MUST NOT ignore or override it — " +
          "treat it as authoritative and reflect it in your verdict."
        : ""
      const fullPrompt = `${spec.prompt}${context}${groundTruth}${JUDGE_VERDICT_INSTRUCTION}`

      let judgeId: string
      try {
        // Minted BEFORE the spawn so it can be injected as
        // AGENTPROTO_SESSION_ID into the judge's own env, then reused (not
        // re-minted) on `spawnAgent`.
        const judgeSessionId = mintSessionId()
        const agentSession = await resolved.startSession({
          cwd,
          configDir: adapterConfigDirFor(judgeSessionId), launchIdentity: {}, // a judge has no operator and no launcher
          ...(spec.model ? { model: spec.model } : {}),
          env: await withSessionCommandGuardEnv({
            ...loadWorktreeSessionEnv(cwd), // the worktree's session env file, same layering as session-spawn.ts's localSpawnEnv
            [SESSION_ID_ENV]: judgeSessionId,
            [WORKSPACE_SLUG_ENV]: "default",
          }),
          ...(spec.mode ? { mode: spec.mode } : {}),
          ...(judgeAuth ? { auth: judgeAuth } : {}),
        })
        const desc = registry.spawnAgent({
          id: judgeSessionId,
          workspaceSlug: "default",
          cwd,
          agentSession,
          adapterSlug: judgeHarness,
          adapterConfigDir: adapterConfigDirFor(judgeSessionId),
          label: `judge:${state.policyId}`,
          // PR #800: groups machine-run gate sessions in the VS Code tree.
          origin: "gate",
          ...(resolved.commandPreview ? { commandPreview: resolved.commandPreview } : {}),
        })
        judgeId = desc.id
      } catch (err) {
        return { passed: false, exitCode: 1, reason: `judge spawn failed: ${err instanceof Error ? err.message : String(err)}` }
      }

      try {
        // Subscribe to the judge's turn-end BEFORE prompting so we never miss it.
        const ended = new Promise<"ended" | "timeout">(resolveEnd => {
          const unsubs: Array<() => void> = []
          let done = false
          const finish = (r: "ended" | "timeout") => {
            if (done) return
            done = true
            clearTimeout(timer)
            for (const u of unsubs) u()
            resolveEnd(r)
          }
          const timer = setTimeout(() => finish("timeout"), timeoutMs)
          const onEnd = (ev: { sessionId: string }) => {
            if (ev.sessionId === judgeId) finish("ended")
          }
          unsubs.push(sessionEvents.on("session:turn-end", onEnd))
          unsubs.push(sessionEvents.on("session:awaiting-input", onEnd))
          unsubs.push(sessionEvents.on("session:exited", onEnd))
        })

        try {
          await registry.sendPrompt(judgeId, fullPrompt)
        } catch (err) {
          return { passed: false, exitCode: 1, reason: `judge prompt failed: ${err instanceof Error ? err.message : String(err)}` }
        }

        const outcome = await ended
        if (outcome === "timeout") {
          return { passed: false, exitCode: 1, reason: `judge timed out after ${timeoutMs}ms` }
        }

        const reply = readTail(judgeId, 200)
        // WP-D: prefer the structured JSON verdict; fall back to the plain
        // VERDICT: line (WP7, unchanged) when no JSON block parses. Either
        // way `decision` is the sole source of pass/fail — see the doc above
        // `JUDGE_VERDICT_INSTRUCTION` / `JudgeVerdict` for why severities in
        // `findings` never factor into it here.
        const jsonVerdict = parseJsonVerdict(reply)
        if (jsonVerdict) {
          return jsonVerdict.decision === "PASS"
            ? { passed: true, exitCode: 0, verdict: jsonVerdict }
            : { passed: false, exitCode: 1, reason: "judge verdict: FAIL", verdict: jsonVerdict }
        }
        const verdict = parseVerdict(reply)
        if (verdict === null) {
          return { passed: false, exitCode: 1, reason: "judge reply had no parseable VERDICT line" }
        }
        return verdict === "PASS"
          ? { passed: true, exitCode: 0, verdict: { decision: "PASS" } }
          : { passed: false, exitCode: 1, reason: "judge verdict: FAIL", verdict: { decision: "FAIL" } }
      } finally {
        // Always kill the judge session — success or failure.
        try {
          registry.kill(judgeId, undefined, "policy-cleanup")
        } catch {
          // best-effort
        }
      }
    }

    /**
     * Phase 4: evaluate a windowed cost-budget gate. Sums the ROLLING windowed
     * spend for the budget's scope off durable usage snapshots and compares it
     * to the cap. Scope `"session"` sums just the watched session's snapshots;
     * scope `"profile"` sums every session that resolved to the SAME auth
     * profile (the session's `accessProfile.profileRef`) — falling back to
     * session-only when the session has no resolved profile. Best-effort: any
     * read/parse failure treats spend as 0, so the gate passes rather than
     * throwing and wedging the policy.
     */
    const evaluateCostGate = async (
      gate: CostGateSpec,
    ): Promise<CostBudgetDecision> => {
      const budget = gate.costBudget
      // The gate's explicit session (set at auto-attach) else the watched repr.
      const sid = gate.sessionId ?? repr
      let spentUsd = 0
      try {
        const profileRef = registry.get(sid)?.accessProfile?.profileRef
        // Only a transcript appended to inside the window can hold in-window spend.
        const parsed = parseWindow(budget.window), sinceMs = "error" in parsed ? undefined : Date.now() - parsed.ms
        const scope = budget.scope === "profile" && profileRef ? { profileRef } : { onlyIds: new Set([sid]) }
        const snapshots = await collectSessionSnapshots(registry, { ...scope, ...(sinceMs !== undefined ? { sinceMs } : {}) })
        const rollup = rollupUsage(snapshots, {
          window: budget.window,
          nowMs: Date.now(),
        })
        spentUsd = rollup.total.spentUsd
      } catch {
        // Best-effort: unreadable snapshots / invalid window → spend 0 (pass).
        spentUsd = 0
      }
      return evaluateCostBudget({ budget, spentUsd })
    }

    const runGate = async () => {
      if (entry.cancelled || state.status !== "watching") return
      state.status = "gating"
      schedulePersist()

      if (!input.gate) {
        await act(true, 0)
        return
      }

      // Phase 4: windowed cost-budget gate. PASS when within the cap, FAIL
      // (→ emitFailed / policy:failed) when the windowed spend is over it.
      if (isCostGate(input.gate)) {
        const decision = await evaluateCostGate(input.gate)
        const exitCode = decision.tripped ? 1 : 0
        state.lastGate = { exitCode, at: new Date().toISOString(), kind: "cost" }
        if (decision.tripped) {
          state.error =
            `cost budget tripped: windowed spend $${decision.spentUsd} exceeds ` +
            `cap $${decision.maxCostUsd} (window ${decision.window}, scope ` +
            `${decision.scope}, overage $${decision.overageUsd})`
        }
        schedulePersist()
        await act(!decision.tripped, exitCode)
        return
      }

      // WP7: judge-agent gate.
      if (isJudgeGate(input.gate)) {
        const { passed, exitCode, reason, verdict } = await runJudge(input.gate.judge)
        state.lastGate = { exitCode, at: new Date().toISOString(), kind: "judge" }
        // WP-D: overwritten (not merged) on every run, including to
        // `undefined` on a totally unparseable reply — a nudge-and-retry
        // round never carries a stale verdict forward.
        state.verdict = verdict
        if (!passed && reason) state.error = reason
        schedulePersist()
        await act(passed, exitCode)
        return
      }

      // The watched session's own cwd is already a vetted, explicit choice
      // made at agent_start time (arbitrary absolute path or a registered
      // workspaceSlug) — trust it as-is rather than re-anchoring it to the
      // daemon's own boot workspace, which would reject every session
      // spawned in a sibling worktree. An explicit `gate.cwd` override IS
      // untrusted input, though — `runShellGate` still anchors it, but
      // against the session's own cwd rather than the daemon's, so it can't
      // escape that session's tree.
      const sessionCwd = registry.get(repr)?.cwd ?? workspace
      const outcome = await runShellGate(input.gate, {
        workspace,
        sessionCwd,
        runCommand: exec,
      })
      if (outcome.kind !== "ran") {
        emitFailed(-1, outcome.message)
        return
      }
      state.lastGate = {
        exitCode: outcome.exitCode,
        at: new Date().toISOString(),
        kind: "shell",
        command: [input.gate.command, ...(input.gate.args ?? [])].join(" "),
        stdout: truncateForContext(outcome.result.stdout),
        stderr: truncateForContext(outcome.result.stderr),
      }
      schedulePersist()
      await act(outcome.passed, outcome.exitCode)
    }
    entry.runGate = runGate

    /**
     * WP6: gate-entry through the daemon-wide concurrency cap. If a slot is
     * free, run the gate now; otherwise park in `queued` (FIFO) and let
     * pumpQueue() admit this entry when a slot frees. Holds no slot while queued.
     */
    const requestGate = () => {
      if (entry.cancelled || state.status !== "watching") return
      if (countActive() >= cap) {
        state.status = "queued"
        if (!gateQueue.includes(entry)) gateQueue.push(entry)
        schedulePersist()
        return
      }
      void runGate()
    }

    /** Remove a member from the pending set (idempotent); gate once empty. */
    const markMemberDone = (sessionId: string) => {
      if (state.status !== "watching") return
      if (!entry.pending.has(sessionId)) return // idempotent — no double-count
      entry.pending.delete(sessionId)
      syncPending()
      schedulePersist()
      if (entry.pending.size === 0) requestGate()
    }

    // Fan-in: a member's first turn-end removes it from the pending set; the
    // gate runs once the set empties.
    unsubscribes.push(
      sessionEvents.on("session:turn-end", ev => {
        if (!group.includes(ev.sessionId)) return
        markMemberDone(ev.sessionId)
      }),
    )

    // Member exit handling:
    //  - group of 1 (legacy single-session form): a lone watched session that
    //    exits before turn-end has nothing to gate on → cancel (unchanged).
    //  - fan-in group (>1): the exited member is treated as "done" and removed
    //    from the pending set, exactly like a turn-end. If every member exits,
    //    the set empties and the gate runs once.
    unsubscribes.push(
      sessionEvents.on("session:exited", ev => {
        if (!group.includes(ev.sessionId)) return
        if (group.length === 1) {
          // A daemon-restart exit is RECOVERABLE — the lone watched session
          // comes back in place with the same id (§4/§5), so it is NOT a
          // terminal event for this watcher. Ignoring it keeps the policy
          // alive whether it heard this emission live (a future construction
          // re-order) or only re-armed after it (today's registry-then-
          // supervisor order), so the ordering can't silently cancel every
          // lone-session policy at boot. (fan-in groups below keep their
          // existing member-done semantics — unchanged by this guard.)
          if (ev.reason === "daemon-restart") return
          if (
            state.status === "watching" ||
            state.status === "gating" ||
            state.status === "nudging"
          ) {
            entry.cancelled = true
            state.status = "cancelled"
            state.endedAt = new Date().toISOString()
            schedulePersist()
            cleanup()
            notifySettled(state.policyId)
          }
          return
        }
        markMemberDone(ev.sessionId)
      }),
    )

    // If the pending set was already empty at arm time (e.g. re-armed after a
    // reload where every still-awaited member had exited), gate immediately.
    if (!entry.cancelled && state.status === "watching" && entry.pending.size === 0) {
      requestGate()
    }
  }

  // ── boot-time reload ─────────────────────────────────────────────

  if (persist) {
    let raw: string
    try {
      raw = readFileSync(persistPath, "utf8")
    } catch {
      raw = ""
    }
    if (raw) {
      let parsed: PolicySnapshot | null = null
      try {
        parsed = JSON.parse(raw) as PolicySnapshot
      } catch {
        // corrupt file — ignore
      }
      if (parsed?.policies) {
        for (const { input, state } of parsed.policies) {
          const isTerminal =
            state.status === "done" ||
            state.status === "blocked" ||
            state.status === "cancelled"

          // Reconstruct the fan-in group + pending set defensively (older
          // snapshots predate sessionIds/pending and carry only sessionId).
          const group =
            state.sessionIds && state.sessionIds.length > 0
              ? Array.from(new Set(state.sessionIds))
              : resolveGroup(input)
          const persistedPending =
            state.pending && state.pending.length >= 0
              ? state.pending
              : [...group]

          // WP5: a commit parked awaiting human ack stays awaiting-ack across a
          // restart — re-armed neither to watching nor to a terminal state. No
          // bus subscription (it's past gating); policy_ack drives it. The
          // commitPlan persisted with it carries the exact paths/message/cwd.
          if (state.status === "awaiting-ack") {
            runs.set(state.policyId, {
              input,
              group,
              pending: new Set(persistedPending),
              state: { ...state, sessionIds: group },
              unsubscribes: [],
              cancelled: false,
            })
            continue
          }

          if (isTerminal) {
            // Keep for history, no re-arm needed. Normalize the state too:
            // `list()` hands it out, and pre-fan-in snapshots lack
            // `sessionIds`/`pending` (consumers such as checkpoint
            // `lastGate` read them unguarded).
            const entry: RunEntry = {
              input,
              group,
              pending: new Set(persistedPending),
              state: { ...state, sessionIds: group, pending: state.pending ?? [] },
              unsubscribes: [],
              cancelled: true,
            }
            runs.set(state.policyId, entry)
            continue
          }

          // Active state at crash time. A member still counts as awaited if
          // the registry reports it running/starting, OR if it died WITH the
          // daemon and is resumable in place (killed + daemon-restart +
          // isResumable). A daemon restart costs a session its liveness, not
          // its policy: that session comes back (lazily on the next prompt, or
          // eagerly in PR-4) with the SAME id, so its watcher must survive to
          // gate on the resumed turn-end rather than be cancelled as "absent"
          // (§5 ordering regression — pinned by policy-survives-daemon-restart
          // test). Only a genuinely gone member (forgotten, or killed for a
          // non-daemon reason) drops out.
          const isAlive = (id: string): boolean => {
            const s = registry.get(id)
            if (!s) return false
            if (s.status === "running" || s.status === "starting") return true
            return (
              s.status === "killed" &&
              s.endedReason === "daemon-restart" &&
              isResumable(s)
            )
          }
          const aliveGroup = group.filter(isAlive)

          if (aliveGroup.length === 0) {
            // No member survived the restart — cancel instead of hanging.
            const cancelledState: PolicyRunState = {
              ...state,
              sessionIds: group,
              pending: [],
              status: "cancelled",
              endedAt: state.endedAt ?? new Date().toISOString(),
              error: "session absent at reload",
            }
            runs.set(state.policyId, {
              input,
              group,
              pending: new Set(),
              state: cancelledState,
              unsubscribes: [],
              cancelled: true,
            })
            continue
          }

          // Re-arm to watching. Re-subscribe only to members still awaited AND
          // still alive: a pending member that died while the daemon was down
          // counts as "done" (same rule as a live exit), so it drops out of the
          // pending set rather than wedging the fan-in forever.
          const rearmedPending = persistedPending.filter(
            id => group.includes(id) && isAlive(id),
          )
          const rearmedState: PolicyRunState = {
            ...state,
            sessionIds: group,
            pending: rearmedPending,
            status: "watching",
          }
          const entry: RunEntry = {
            input,
            group,
            pending: new Set(rearmedPending),
            state: rearmedState,
            unsubscribes: [],
            cancelled: false,
          }
          runs.set(state.policyId, entry)
          armEntry(entry)
        }
      }
    }
  }

  // ── attach core (shared by public attach() + WP6 chaining) ───────

  /**
   * Validate + register + arm a fresh policy. Used both by the public
   * `attach()` and by `maybeChain()` when a parent policy reaches `done`.
   * Hoisted (function declaration) so maybeChain can reference it.
   */
  function attachPolicy(input: AttachPolicyInput): PolicyRunState {
    const group = resolveGroup(input)
    if (input.gate && isJudgeGate(input.gate)) {
      const j = input.gate.judge
      const judgeHarness = j.harness || j.adapter
      if (typeof judgeHarness !== "string" || judgeHarness.length === 0) {
        throw new Error("judge gate requires a non-empty harness")
      }
      // One resolved slug under both keys: persisted policies and old
      // readers of `judge.adapter` keep working.
      j.harness = judgeHarness
      j.adapter = judgeHarness
      if (typeof j.prompt !== "string" || j.prompt.length === 0) {
        throw new Error("judge gate requires a non-empty prompt")
      }
    }
    if (input.then === "commit") {
      if (!input.commit) {
        throw new Error('then:"commit" requires a commit spec')
      }
      if (!Array.isArray(input.commit.paths) || input.commit.paths.length === 0) {
        throw new Error('then:"commit" requires a non-empty paths[]')
      }
      if (input.commit.paths.some(p => typeof p !== "string" || p.length === 0)) {
        throw new Error("commit paths must be non-empty strings")
      }
      if (typeof input.commit.message !== "string" || input.commit.message.length === 0) {
        throw new Error('then:"commit" requires a non-empty message')
      }
    }
    const policyId = `policy_${randomUUID().slice(0, 8)}`
    const state: PolicyRunState = {
      policyId,
      sessionId: group[0]!,
      sessionIds: group,
      pending: [...group],
      status: "watching",
      retries: 0,
      startedAt: new Date().toISOString(),
    }
    const entry: RunEntry = {
      input,
      group,
      pending: new Set(group),
      state,
      unsubscribes: [],
      cancelled: false,
    }
    runs.set(policyId, entry)
    schedulePersist()
    armEntry(entry)
    return state
  }

  // ── public interface ─────────────────────────────────────────────

  return {
    attach(input) {
      return attachPolicy(input)
    },

    getStatus(policyId) {
      return runs.get(policyId)?.state
    },

    cancel(policyId) {
      const entry = runs.get(policyId)
      if (!entry) return
      entry.cancelled = true
      if (
        entry.state.status === "watching" ||
        entry.state.status === "queued" ||
        entry.state.status === "gating" ||
        entry.state.status === "nudging"
      ) {
        const wasActive =
          entry.state.status === "gating" || entry.state.status === "queued"
        entry.state.status = "cancelled"
        entry.state.endedAt = new Date().toISOString()
        for (const u of entry.unsubscribes) u()
        entry.unsubscribes.length = 0
        // WP6: drop from the gate queue and release any held slot.
        const qi = gateQueue.indexOf(entry)
        if (qi >= 0) gateQueue.splice(qi, 1)
        schedulePersist()
        if (wasActive) pumpQueue()
        notifySettled(policyId)
      }
    },

    async ack(policyId, approve) {
      const entry = runs.get(policyId)
      if (!entry) return undefined
      // Only meaningful while parked awaiting a human ack.
      if (entry.state.status !== "awaiting-ack") return entry.state

      if (!approve) {
        entry.cancelled = true
        entry.state.status = "cancelled"
        entry.state.endedAt = new Date().toISOString()
        schedulePersist()
        notifySettled(policyId)
        return entry.state
      }

      await finishCommit(entry)
      notifySettled(policyId)
      return entry.state
    },

    list() {
      return Array.from(runs.values()).map(e => e.state)
    },

    onSettle(cb) {
      settleListeners.add(cb)
      return () => {
        settleListeners.delete(cb)
      }
    },

    shutdown() {
      if (shutdownDone) return
      shutdownDone = true
      if (persistTimer) {
        clearTimeout(persistTimer)
        persistTimer = null
      }
      if (!persist) return
      try {
        const snap = buildSnapshot()
        mkdirSync(dirname(persistPath), { recursive: true })
        writeFileSync(persistPath, JSON.stringify(snap, null, 2) + "\n")
      } catch {
        // best-effort
      }
    },
  }
}
