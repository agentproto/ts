/**
 * Task ledger v1 — the multi-party WRITE-model.
 *
 * Where Activity (`activities.ts`) answers "what is *executing/waiting* now"
 * (a projection, read-only), the Task ledger answers "what *should be done*,
 * by whom" — declared intent, a legitimate source of truth, writable by the
 * supervisor that assigns work, the executor that does it, and the human
 * watching both. Modeled on the harness's own TaskCreate/TaskUpdate
 * semantics: nullable claimable owner, informational `blockedBy`, a small
 * status set.
 *
 * State machine (deliberately small):
 *   pending ⇄ in_progress → done | failed
 *   in_progress ⇄ awaiting_approval → cancelled (denied)
 *   pending | in_progress | awaiting_approval → cancelled
 *   done → pending only via an explicit reopen (creator/operator; bumps rev,
 *   records who in `meta.reopenedBy` — no silent resurrection)
 *
 * Approval gate — `awaiting_approval` (E1b, on top of E1a's approvals
 * engine): a task parked on one or more `approvalIds` (with an optional
 * `artifacts` trail pointing at session artifacts or approval payloads).
 * `linkApproval` is the synchronous wiring point a caller uses at
 * `approval_request` time (see `session-event-bus.ts`'s
 * `ApprovalRequestedEvent` doc); `task_update` can set the same fields
 * directly. The ledger itself subscribes to `approval:decided`: approved →
 * `in_progress`; denied → `cancelled` with `closedReason: "denied"` — a
 * SYSTEM transition, not subject to the update() ACL (mirrors `settleVerify`
 * and `releaseTask` below).
 *
 * Ownership (two roles, no per-field matrix):
 *   - `owner` absent = claimable. Claim is CAS: `owner` absent AND `rev` matches.
 *   - The OWNER (an executor session, or the operator that claimed) may set
 *     status / release itself / attach a note or evidence. The CREATOR and
 *     the OPERATOR may additionally edit title/description/blockedBy,
 *     reassign `owner`, cancel, and reopen.
 *
 * Scoping — implicit boards (no board rows, no board CRUD): a session
 * caller's default board is its spawn-stamped `meta.boardId` when present
 * (`agent_start.boardId`: joins several depth-0 roots onto ONE board), else
 * `tree:<rootSessionId>` (walk `parentSessionId` to the depth-0 root: a
 * supervisor and its executors share a board); an operator's is
 * `ws:<workspaceSlug>`. An explicit `boardId` overrides on every verb. A
 * session may reach its own lineage's `tree:*` board, never a sibling
 * tree's; non-`tree:` boards are cooperative namespaces in v1.
 *
 * Done integrity — two tiers (enforced only where declared). The ledger
 * never refuses a status write it can't verify, and never launders one
 * either:
 *   - Tier 0 (no `verify`): a done report is accepted and stamped
 *     `verification: {kind:"self-report"|"human"}` — visibly casual.
 *   - Tier 1 (`verify` declared): a done report does NOT transition. The
 *     injected gate-runner (default: the supervisor's own completion-policy
 *     machinery — attach a one-shot `gate: task.verify, then:"emit"` policy
 *     on the owning session; ownerless → the same allowlisted runCommand
 *     path) runs the gate in the background. Green → done +
 *     `verification:{kind:"gate", policyId}`. Red → stays in_progress,
 *     `lastVerifyError` set, `task:changed` fires. The background hop is
 *     load-bearing: the policy gates on the OWNING session's turn-end, and
 *     that turn cannot end while the executor is blocked awaiting the
 *     `task_update` result — awaiting the gate inline would deadlock.
 *   - Evidence shortcut: `{status:"done", evidence:{policyId}}` accepts an
 *     already-passed policy (read via the supervisor slice) without
 *     re-running anything.
 *
 * Liveness (passive): `session:exited` RELEASES (never fails) any
 * in_progress task whose owner died — owner cleared, back to `pending`,
 * reason in `meta`. Same at boot for owners that didn't survive a daemon
 * restart. Tasks are intent, not runs.
 *
 * Persistence mirrors `routine-runner.ts`/`supervisor.ts`: opt-in (default on
 * only with a `persistPath`), atomic write-tmp+rename, debounced async writes,
 * sync flush in `dispose()`. Boot loads as-is; the ONLY boot mutation is
 * releasing orphaned in_progress owners.
 *
 * Deliberately NOT here (v1): dependency scheduling (`blockedBy` is
 * display-only), auto-claim, priorities, board CRUD/GC, an Activity.taskId
 * write path (Activity joins at read time over the edges this record already
 * exposes: `sessions[]` + `verification.policyId`), and — never —
 * turn-end-based auto-completion: a turn ending is not a task being done.
 */

import { agentprotoHome } from "../agentproto-home.js"
import { isLiveSession } from "./lineage-handover.js"
import { isDeclaredSuccessor } from "../sessions/owner.js"
import { randomUUID } from "node:crypto"
import { basename, dirname, join } from "node:path"
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
  promises as fsp,
} from "node:fs"

import type {
  ApprovalDecidedEvent,
  SessionEventBus,
  TaskChangedEvent,
} from "../sessions/event-bus.js"
import { createSystemWriter } from "./task-ledger-system.js"
import { readiness } from "./task-ledger-types.js"
import type { TaskBurstMonitor } from "./task-burst-monitor.js"
import { createLinkWriter, type TaskLinkWriter, type TaskPrLink } from "./task-links.js"
import type { TaskClosedReason, TaskEvidenceSource, TaskHold, TaskReadiness, TaskSystemWriter } from "./task-ledger-types.js"
import type { GateSpec, JudgeGateSpec, CostGateSpec } from "./supervisor.js"
import { runCommand as defaultRunCommand } from "../command-tools.js"
import type { RunCommandInput, ExecuteResult } from "../command-tools.js"
import {
  describeGateRefusal,
  isShellGateExecAllowed,
  loadAllowlistEntries,
  resolveShellGateExec,
} from "../command-allowlist.js"

export { readiness, TASK_CLOSED_REASONS, TASK_EVIDENCE_SOURCES } from "./task-ledger-types.js"
export type * from "./task-ledger-types.js"

// ── Data model ───────────────────────────────────────────────────────

export const TASK_STATUSES = [
  "pending",
  "in_progress",
  "awaiting_approval",
  "done",
  "failed",
  "cancelled",
] as const
export type TaskStatus = (typeof TASK_STATUSES)[number]

/** Parse a raw query/body value into a TaskStatus, or undefined when it
 *  isn't one — the `parseActivityState` idiom for the `/tasks` routes. */
export function parseTaskStatus(raw: string | null | undefined): TaskStatus | undefined {
  return TASK_STATUSES.find(s => s === raw)
}

/** Closed (terminal) task statuses — excluded from `list()` by default. */
export function isClosedTaskStatus(status: TaskStatus): boolean {
  return status === "done" || status === "failed" || status === "cancelled"
}

/**
 * How a `done` was reached — never absent on a done task, and surfaced
 * verbatim in every read so a UI can render self-reported done visually
 * distinct from a gate-passed one ("gate passed", never "verified correct").
 */
export type TaskVerification =
  | { kind: "self-report"; by: string; ts: string }
  | { kind: "gate"; policyId?: string; exitCode?: number; ts: string }
  | { kind: "human"; ts: string }
  | {
      kind: "evidence"
      source: TaskEvidenceSource
      ref: string
      by: string
      ts: string
    }

/**
 * A link on a task, pointing either at a durable session artifact
 * (`session-artifacts.ts` — content-addressed, `sessionId` + `key` +
 * `sha256`) or at one of E1a's approval payloads (`approvalId`, resolved
 * through the approvals engine). Opaque to the ledger — it never dereferences
 * either shape, only stores and returns it.
 */
export type TaskArtifactLink =
  | { sessionId: string; key: string; sha256: string }
  | { approvalId: string }

export interface TaskRecord {
  taskId: string
  /** Scope — see the board rules in the module docblock. */
  boardId: string
  title: string
  description?: string
  status: TaskStatus
  /** sessionId | "human" | "operator"; ABSENT = claimable. */
  owner?: string
  /** Session that explicitly accepted the current claim. */
  claimedBy?: string
  /** Caller identity at create time: a sessionId or "operator". */
  createdBy: string
  /** INFORMATIONAL in v1 — no scheduler reads it. */
  blockedBy?: string[]
  /** Approvals (E1a's `ApprovalRecord.id`s) gating this task. Set via
   *  `linkApproval` or `task_update`. Driving one into `awaiting_approval`
   *  requires this to end up non-empty. */
  approvalIds?: string[]
  /** Evidence trail — session artifacts and/or approval payload pointers.
   *  See {@link TaskArtifactLink}. */
  artifacts?: TaskArtifactLink[]
  /** Every session linked to this task, claimers and linked-only spawns
   *  (append-only) — one of the two edges the Activity projector joins on. */
  sessions?: string[]
  /** OPT-IN done-gate. Reuses the supervisor's GateSpec verbatim, so shell
   *  and judge gates both work unchanged. */
  verify?: GateSpec
  /** How done was reached — never absent on `done`. Its `policyId` is the
   *  second Activity join edge. */
  verification?: TaskVerification
  /** Why the last Tier-1 done report did NOT transition. Cleared on a
   *  successful done. */
  lastVerifyError?: string
  /** Optimistic-concurrency token — every write CASes on it. */
  rev: number
  createdAt: string
  updatedAt: string
  closedAt?: string
  /** Why the task was closed without completing. The only place it is
   *  written is `setClosedReason`; legacy `meta.reason === "denied"` is read
   *  as `closedReason: "denied"` on load. */
  closedReason?: TaskClosedReason
  /** Set when the task is parked on an answer or an external event. */
  hold?: TaskHold
  /** Pull requests linked to this task (see `task-links.ts`); one entry per url. */
  prs?: TaskPrLink[]
  /** Same-board dedupe key given at create time. */
  idempotencyKey?: string
  /** ISO date after which the task is considered stale. Stored only. */
  expiresAt?: string
  /** Derived on reads (`get`/`list`); never persisted. */
  readiness?: TaskReadiness
  /** Free-form provenance: prUrl, worktreePath, actionId, release reasons. */
  meta?: Record<string, string>
}

// ── Caller identity ──────────────────────────────────────────────────

/**
 * Who is talking to the ledger. A spawned child arrives through the scoped
 * orchestrator gateway carrying `callerScope.ownerSessionId`
 * (orchestration-tools.ts) → `{kind:"session"}`. The root `/mcp` endpoint
 * attributed by `?callerSessionId=` is ALSO that session; only an
 * unattributed root endpoint and the `/tasks` HTTP routes are operator
 * context.
 *
 * `actsAsOperator` is set ONLY when `config.json`'s
 * `defaults.tasks.operatorDelegates` names the session: it keeps the
 * ledger's operator rights (any board, any task, `ws:<slug>` default board)
 * while `callerId` still attributes writes to the session's own id.
 */
export type TaskCaller =
  | { kind: "operator" }
  | {
      kind: "session"
      sessionId: string
      actsAsOperator?: true
      /** Set ONLY for a spawn-tree DESCENDANT of an operator delegate. It
       *  grants manager rights on the operator's `ws:<slug>` board and
       *  nothing else: no other board, no `tree:*` task it doesn't own. */
      delegateDescendant?: true
    }

/** Owner values that are NOT session ids — never released on session death. */
const NON_SESSION_OWNERS: readonly string[] = ["human", "operator"]

// ── Structural dependency slices ─────────────────────────────────────
// Narrow slices (the reconciler's `ReconcilerRegistry` pattern): the real
// SessionsRegistry / CompletionPolicySupervisor satisfy them structurally,
// and tests fake them without casts.

/** What the ledger reads off one session descriptor. */
export interface TaskLedgerSessionSlice {
  parentSessionId?: string
  workspaceSlug?: string
  status?: string
  /** Declared successor (`SessionDescriptor.succeededBy`): rights over a
   *  predecessor's tasks pass to it once the predecessor is no longer live. */
  succeededBy?: string
  cwd?: string
  /** Spawn-time hint map (`SessionDescriptor.meta`). The ledger reads one
   *  key: `boardId`, an explicitly-stamped board (`agent_start.boardId`)
   *  that wins over the lineage walk — see `resolveBoardId`. */
  meta?: Record<string, string>
}

/** The registry slice — `SessionsRegistry.get` satisfies it. */
export interface TaskLedgerRegistry {
  get(id: string): TaskLedgerSessionSlice | undefined
}

/**
 * The supervisor slice the ledger (and its default gate-runner) needs —
 * `CompletionPolicySupervisor` satisfies it. `attach` is only ever called
 * with a one-shot emit policy; `getStatus` backs the evidence shortcut;
 * `onSettle` is the single reliable settlement signal (some terminal
 * transitions emit no bus event — see supervisor.ts).
 */
export interface TaskVerifySupervisor {
  attach(input: { sessionId: string; gate: GateSpec; then: "emit" }): {
    policyId: string
  }
  getStatus(policyId: string):
    | { status: string; lastGate?: { exitCode: number }; error?: string }
    | undefined
  onSettle(cb: (policyId: string) => void): () => void
}

// ── Gate-runner port ─────────────────────────────────────────────────

export interface TaskGateOutcome {
  passed: boolean
  /** The completion policy that ran the gate, when one did — recorded on
   *  `verification.policyId` so Activity can join later. */
  policyId?: string
  exitCode?: number
  /** Why the gate failed — lands on `lastVerifyError`. */
  error?: string
}

/**
 * The injectable Tier-1 verification port. `ownerSessionId` is present when
 * the task's owner is a session (attach a one-shot policy on it); absent for
 * an ownerless context (human/operator owner, dead session) where only a
 * direct shell run makes sense. Tests inject a fake so no real policy ever
 * spawns; production wires {@link createSupervisorTaskGateRunner}.
 */
export type TaskGateRunner = (input: {
  gate: GateSpec
  ownerSessionId?: string
  /** cwd hint for the ownerless shell path (e.g. the dead owner's cwd). */
  cwd?: string
}) => Promise<TaskGateOutcome>

/** Narrow a gate spec to the judge variant (mirrors supervisor.ts). */
function isJudgeGateSpec(gate: GateSpec): gate is JudgeGateSpec {
  return "judge" in gate
}

/** Narrow a gate spec to the cost-budget variant (mirrors supervisor.ts). */
function isCostGateSpec(gate: GateSpec): gate is CostGateSpec {
  return "costBudget" in gate
}

/** How long the default gate-runner waits for the one-shot policy to settle
 *  before giving up. Generous: the policy gates on the owning session's NEXT
 *  turn-end, which can be minutes away. */
const DEFAULT_VERIFY_SETTLE_TIMEOUT_MS = 10 * 60_000

/**
 * The production gate-runner: Tier-1 done through the supervisor's existing
 * completion-policy machinery. Owner session alive → attach a one-shot
 * `{gate, then:"emit"}` policy on it and wait for settlement (done → passed;
 * blocked → failed with the gate's exit code; cancelled → the owner exited
 * before the gate could run). Ownerless → run a shell gate directly through
 * the same allowlisted runCommand path command_execute and the supervisor
 * use (judge gates need a live owning session and fail-safe to FAIL).
 */
export function createSupervisorTaskGateRunner(opts: {
  supervisor: TaskVerifySupervisor
  registry: TaskLedgerRegistry
  /** Workspace root — anchors the allowlist + the ownerless gate cwd. */
  workspace: string
  /** Inject the command runner (tests mock it). Defaults to the host's. */
  runCommand?: (input: RunCommandInput) => Promise<ExecuteResult>
  /** Max wait for the one-shot policy to settle. Default 10 minutes. */
  settleTimeoutMs?: number
}): TaskGateRunner {
  const { supervisor, registry, workspace } = opts
  const exec = opts.runCommand ?? defaultRunCommand
  const settleTimeoutMs = opts.settleTimeoutMs ?? DEFAULT_VERIFY_SETTLE_TIMEOUT_MS

  const waitForSettle = (policyId: string): Promise<TaskGateOutcome> =>
    new Promise(resolve => {
      let settled = false
      const finish = (outcome: TaskGateOutcome): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        unsub()
        resolve(outcome)
      }
      const read = (): void => {
        const state = supervisor.getStatus(policyId)
        if (!state) {
          finish({ passed: false, policyId, error: "verify policy vanished" })
          return
        }
        if (state.status === "done") {
          finish({
            passed: true,
            policyId,
            exitCode: state.lastGate?.exitCode ?? 0,
          })
        } else if (state.status === "blocked") {
          finish({
            passed: false,
            policyId,
            ...(state.lastGate ? { exitCode: state.lastGate.exitCode } : {}),
            error:
              state.error ??
              `verify gate failed (exit ${state.lastGate?.exitCode ?? "?"})`,
          })
        } else if (state.status === "cancelled") {
          finish({
            passed: false,
            policyId,
            error: "owner session exited before the verify gate ran",
          })
        }
        // Any other status (watching/gating/…) → keep waiting.
      }
      const timer = setTimeout(() => {
        finish({
          passed: false,
          policyId,
          error: `verify gate did not settle within ${settleTimeoutMs}ms`,
        })
      }, settleTimeoutMs)
      const unsub = supervisor.onSettle(id => {
        if (id === policyId) read()
      })
      // The policy may have settled between attach and this subscription
      // (e.g. an attach on an already-finished turn) — check once.
      read()
    })

  return async ({ gate, ownerSessionId, cwd }) => {
    const ownerDesc = ownerSessionId ? registry.get(ownerSessionId) : undefined
    const ownerAlive =
      !!ownerDesc &&
      (ownerDesc.status === "running" || ownerDesc.status === "starting")

    if (ownerSessionId && ownerAlive) {
      let policyId: string
      try {
        policyId = supervisor.attach({
          sessionId: ownerSessionId,
          gate,
          then: "emit",
        }).policyId
      } catch (err) {
        return {
          passed: false,
          error: `verify policy attach failed: ${err instanceof Error ? err.message : String(err)}`,
        }
      }
      return waitForSettle(policyId)
    }

    // Ownerless context (human/operator owner, or a dead session): a judge
    // gate has no session to run against — fail-safe. A shell gate runs
    // directly through the same allowlist + runner the supervisor uses.
    if (isJudgeGateSpec(gate)) {
      return {
        passed: false,
        error: "judge verify gate requires a live owning session",
      }
    }
    // A cost-budget gate is a windowed spend rollup, not a runnable shell
    // command — it can only be evaluated by the supervisor (which holds the
    // registry + rollup). In the ownerless inline path there is no supervisor
    // policy to attach it to, so fail-safe, exactly like the judge gate above.
    if (isCostGateSpec(gate)) {
      return {
        passed: false,
        error: "cost-budget verify gate must be attached to the supervisor, not run inline",
      }
    }
    try {
      const entries = await loadAllowlistEntries(workspace)
      const gateCwd = gate.cwd ?? cwd ?? workspace
      const target = resolveShellGateExec(gate, gateCwd)
      if (!isShellGateExecAllowed(entries, target)) {
        return {
          passed: false,
          error: describeGateRefusal(
            "verify gate",
            basename(target.command),
            target.shellLine,
          ),
        }
      }
      const result = await exec({
        command: target.command,
        args: target.args,
        cwd: gateCwd,
        timeoutMs: gate.timeoutMs ?? 60_000,
      })
      return result.exitCode === 0
        ? { passed: true, exitCode: 0 }
        : {
            passed: false,
            exitCode: result.exitCode,
            error: `verify gate failed (exit ${result.exitCode})`,
          }
    } catch (err) {
      return {
        passed: false,
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }
}

// ── Public verb inputs / results ─────────────────────────────────────

export interface TaskCreateInput {
  title: string
  description?: string
  /** Explicit board override. Absent → resolved from the caller. */
  boardId?: string
  /** Pre-assign an owner (a sessionId, "human", or "operator"). The task
   *  stays `pending` — assignment is not a start. */
  owner?: string
  blockedBy?: string[]
  verify?: GateSpec
  meta?: Record<string, string>
  /** Same key on the same board: an open task is returned (`existing: true`),
   *  a closed one answers `idempotency_key_closed`. */
  idempotencyKey?: string
  /** ISO date; stored, nothing acts on it. */
  expiresAt?: string
}

export interface TaskListFilter {
  boardId?: string
  status?: TaskStatus
  /** Include done/failed/cancelled. Default false (an explicit closed
   *  `status` filter implies it). */
  includeClosed?: boolean
}

export interface TaskClaimInput {
  taskId: string
  rev: number
}

export interface TaskUpdateInput {
  taskId: string
  rev: number
  status?: TaskStatus
  title?: string
  description?: string
  blockedBy?: string[]
  /** Reassign (a string — creator/operator) or release (`null` — the owner
   *  itself, or creator/operator). */
  owner?: string | null
  /** Evidence shortcut for `status:"done"`: an already-passed policy. */
  evidence?: { policyId: string }
  /** Free-text note, stamped into `meta.note` (last-write-wins). */
  note?: string
  /** Replace the linked approval ids. Owner-settable (like `note`) — not
   *  gated behind the manager-only field-edit check. */
  approvalIds?: string[]
  /** Replace the linked artifact/approval evidence trail. Owner-settable,
   *  same as `approvalIds`. */
  artifacts?: TaskArtifactLink[]
  /** Park the task (`{kind, reason}`; `since` is stamped) or clear the hold
   *  with `null`. Owner, creator or operator. */
  hold?: { kind: TaskHold["kind"]; reason: string } | null
}

/**
 * Every write verb answers with this three-way union: applied / rev-CAS
 * conflict (rebase off `current`) / refused. `verifying: true` marks the
 * Tier-1 done path: the write was ACCEPTED but the status has not
 * transitioned yet — the gate runs in the background and announces its
 * outcome via `task:changed`.
 */
export type TaskWriteResult =
  | { ok: true; task: TaskRecord; verifying?: boolean; existing?: boolean }
  | { ok: false; conflict: true; current: TaskRecord }
  | {
      ok: false
      conflict: false
      error: string
      /** Machine-readable refusal, e.g. `idempotency_key_closed`. */
      code?: string
      taskId?: string
      status?: TaskStatus
    }

export interface TaskLedger {
  create(input: TaskCreateInput, caller: TaskCaller): TaskWriteResult
  list(filter: TaskListFilter | undefined, caller: TaskCaller): TaskRecord[]
  get(taskId: string, caller: TaskCaller): TaskRecord | undefined
  claim(input: TaskClaimInput, caller: TaskCaller): TaskWriteResult
  update(input: TaskUpdateInput, caller: TaskCaller): TaskWriteResult
  /**
   * Link an approval to a task — the synchronous wiring point a caller uses
   * at `approval_request` time (see `ApprovalRequestedEvent`'s doc in
   * `session-event-bus.ts`): appends `approvalId` to `approvalIds`
   * (idempotent) and, when the task is `in_progress`, moves it to
   * `awaiting_approval`. Requires owner or manager; the task must already be
   * `in_progress` or `awaiting_approval` (a pending/closed task has nothing
   * running to wait on). No `rev` — this is an internal wiring verb, not a
   * caller-facing CAS write.
   */
  linkApproval(taskId: string, approvalId: string, caller: TaskCaller): TaskWriteResult
  /** The caller's default board — the spawn-stamped `meta.boardId` (when
   *  present) else `tree:<root>` for a session caller, `ws:<workspaceSlug>`
   *  for the operator. Exposed so the tool/HTTP layers can echo it without
   *  re-deriving lineage. */
  resolveBoardId(caller: TaskCaller, explicit?: string): string
  /**
   * Unscoped snapshot of EVERY task across all boards — the daemon's own
   * internal read, NOT a caller-facing surface (`list` is the scoped one).
   * Used by the Activity projector to join `Activity.taskId` against the
   * ledger's edges, which must see tasks on every board (a supervisor's
   * `tree:` board, executors' private boards) regardless of who is asking.
   */
  snapshot(): readonly TaskRecord[]
  /** Detach bus subscriptions, cancel the debounce timer, sync-flush. */
  dispose(): void
}

// ── Persistence helpers ──────────────────────────────────────────────

const DEFAULT_PERSIST_PATH = (): string =>
  join(agentprotoHome(), "tasks.json")

const PERSIST_DEBOUNCE_MS = 1_500

function loadTasks(persistPath: string): Map<string, TaskRecord> {
  const result = new Map<string, TaskRecord>()
  if (!existsSync(persistPath)) return result
  let raw: string
  try {
    raw = readFileSync(persistPath, "utf8")
  } catch {
    return result
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    // Malformed file — start empty (same recovery policy as routine-runner).
    return result
  }
  if (!Array.isArray(parsed)) return result
  for (const item of parsed) {
    if (!isPersistedTaskRecord(item)) continue
    // Legacy denied-approval cancellations carried `meta.reason`.
    if (item.status === "cancelled" && item.closedReason === undefined && item.meta?.reason === "denied") {
      item.closedReason = "denied"
    }
    result.set(item.taskId, item)
  }
  return result
}

/**
 * Minimal shape check (taskId + a known status + rev); remaining fields are
 * trusted as-written — the "malformed = ignored" loader policy shared with
 * routine-runner / supervisor / tunnel-registry, expressed as a guard
 * instead of a cast.
 */
function isPersistedTaskRecord(value: unknown): value is TaskRecord {
  if (typeof value !== "object" || value === null) return false
  if (!("taskId" in value) || typeof value.taskId !== "string") return false
  if (!("status" in value) || typeof value.status !== "string") return false
  if (parseTaskStatus(value.status) === undefined) return false
  if (!("rev" in value) || typeof value.rev !== "number") return false
  return true
}

function serializeTasks(tasks: Map<string, TaskRecord>): string {
  return JSON.stringify(Array.from(tasks.values()), null, 2) + "\n"
}

// ── Factory ──────────────────────────────────────────────────────────

export function createTaskLedger(opts: {
  registry: TaskLedgerRegistry
  sessionEvents: SessionEventBus
  supervisor: TaskVerifySupervisor
  /** Workspace root for the default gate-runner's ownerless shell path.
   *  Defaults to `process.cwd()` — production passes the gateway's. */
  workspace?: string
  /** Inject the Tier-1 verification port (tests). Defaults to
   *  {@link createSupervisorTaskGateRunner} over `supervisor`. */
  gateRunner?: TaskGateRunner
  /** Slug behind the operator's default `ws:<slug>` board. Default "default". */
  operatorWorkspaceSlug?: string
  /** Absolute path for the persistence file. Defaults to ~/.agentproto/tasks.json */
  persistPath?: string
  /**
   * Enable filesystem persistence. Defaults to `true` when `persistPath` is
   * explicitly supplied, `false` otherwise — same opt-in as routine-runner /
   * supervisor, so unit tests never write to ~/.agentproto/. Production
   * `createGateway` passes `persist: true`.
   */
  persist?: boolean
  /** Actor id stamped on `applySystem*` writes (the steward's); links and releases stay "system". Default "system". */
  systemActorId?: string
  /** Task-creation burst alert: told of each create, disposed with the ledger. */
  burst?: TaskBurstMonitor
}): TaskLedger & TaskSystemWriter & TaskLinkWriter {
  const { registry, sessionEvents, supervisor } = opts
  const workspace = opts.workspace ?? process.cwd()
  const persistPath = opts.persistPath ?? DEFAULT_PERSIST_PATH()
  const persist = opts.persist ?? (opts.persistPath !== undefined)
  const systemActorId = opts.systemActorId ?? "system"
  const operatorBoardId = `ws:${opts.operatorWorkspaceSlug ?? "default"}`
  const gateRunner =
    opts.gateRunner ??
    createSupervisorTaskGateRunner({ supervisor, registry, workspace })

  const tasks = persist ? loadTasks(persistPath) : new Map<string, TaskRecord>()
  /** taskIds with a Tier-1 gate currently in flight — one at a time. */
  const verifying = new Set<string>()
  let persistTimer: ReturnType<typeof setTimeout> | null = null
  let disposed = false

  // ── persistence (WP3 pattern: debounced async, sync flush at dispose) ─

  const writeSnapshotSync = (): void => {
    try {
      mkdirSync(dirname(persistPath), { recursive: true })
      const tmp = `${persistPath}.tmp.${process.pid}`
      writeFileSync(tmp, serializeTasks(tasks), "utf8")
      renameSync(tmp, persistPath)
    } catch {
      // Best-effort — a write failure must not crash the daemon.
    }
  }

  const schedulePersist = (): void => {
    if (!persist || disposed) return
    if (persistTimer) clearTimeout(persistTimer)
    persistTimer = setTimeout(() => {
      void (async () => {
        try {
          await fsp.mkdir(dirname(persistPath), { recursive: true })
          const tmp = `${persistPath}.tmp.${process.pid}`
          await fsp.writeFile(tmp, serializeTasks(tasks), "utf8")
          await fsp.rename(tmp, persistPath)
        } catch {
          // Best-effort, same as the sync path.
        }
      })()
    }, PERSIST_DEBOUNCE_MS)
  }

  // ── board resolution + access ────────────────────────────────────

  const isLiveId = (id: string): boolean => {
    const d = registry.get(id)
    return d !== undefined && isLiveSession({ status: d.status as never })
  }

  /** Walk `parentSessionId` to the depth-0 root (cycle-guarded). A session
   *  the registry doesn't know is its own root. */
  const rootOf = (sessionId: string): string => {
    let current = sessionId
    const seen = new Set<string>()
    while (!seen.has(current)) {
      seen.add(current)
      const parent = registry.get(current)?.parentSessionId
      if (!parent) break
      current = parent
    }
    return current
  }

  const resolveBoardId = (caller: TaskCaller, explicit?: string): string => {
    if (explicit) return explicit
    if (caller.kind === "session" && !caller.actsAsOperator) {
      // An explicitly-stamped board (`agent_start.boardId` →
      // `SessionDescriptor.meta.boardId`) wins over the lineage walk: the
      // common cowork/operator fan-out spawns several depth-0 roots with NO
      // shared lineage that must still land on ONE board. The per-verb
      // `explicit` arg above still out-ranks the stamp; no stamp ⇒ the
      // lineage default, byte-identical to before.
      const stamped = registry.get(caller.sessionId)?.meta?.boardId
      if (stamped) return stamped
      return `tree:${rootOf(caller.sessionId)}`
    }
    return operatorBoardId
  }

  /**
   * May this caller touch this board at all? Operator → everything. A
   * session caller may reach any `tree:*` board within its OWN lineage
   * (same root — covers its shared supervisor board, its private board, and
   * any descendant's) but never a sibling tree's. Non-`tree:` boards are
   * cooperative namespaces in v1 — that is exactly the explicit-board
   * escape hatch a cowork supervisor uses to join its depth-0 children.
   */
  const canAccessBoard = (caller: TaskCaller, boardId: string): boolean => {
    if (caller.kind === "operator" || caller.actsAsOperator === true) return true
    if (!boardId.startsWith("tree:")) return true
    const target = boardId.slice("tree:".length)
    const targetRoot = rootOf(target)
    const callerRoot = rootOf(caller.sessionId)
    if (targetRoot === callerRoot) return true
    // A replaced (no longer live) root's board stays reachable to the root
    // that DECLARED itself its successor.
    return (
      !isLiveId(targetRoot) &&
      isDeclaredSuccessor(callerRoot, targetRoot, id => registry.get(id)?.succeededBy)
    )
  }

  // ── shared internals ─────────────────────────────────────────────

  const callerId = (caller: TaskCaller): string =>
    caller.kind === "session" ? caller.sessionId : "operator"

  /** Is `caller` the DECLARED successor (`succeededBy` chain, cycle-guarded)
   *  of `predecessorId`, which is no longer live? Same rule as the drive gate:
   *  a live session and its successor never both hold the rights. Never by
   *  label. */
  const isSuccessorOfDead = (caller: TaskCaller, predecessorId: string | undefined): boolean => {
    if (caller.kind !== "session" || predecessorId === undefined) return false
    if (NON_SESSION_OWNERS.includes(predecessorId)) return false
    return (
      !isLiveId(predecessorId) &&
      isDeclaredSuccessor(caller.sessionId, predecessorId, id => registry.get(id)?.succeededBy)
    )
  }

  const isManager = (caller: TaskCaller, task: TaskRecord): boolean =>
    caller.kind === "operator" ||
    caller.actsAsOperator === true ||
    (caller.delegateDescendant === true && task.boardId === operatorBoardId) ||
    (caller.kind === "session" &&
      (caller.sessionId === task.createdBy || isSuccessorOfDead(caller, task.createdBy)))

  const isOwner = (caller: TaskCaller, task: TaskRecord): boolean => {
    if (task.owner === undefined) return false
    if (caller.kind === "operator") {
      return task.owner === "operator" || task.owner === "human"
    }
    if (caller.sessionId === task.owner) return true
    if (isSuccessorOfDead(caller, task.owner)) return true
    return (
      caller.actsAsOperator === true &&
      (task.owner === "operator" || task.owner === "human")
    )
  }

  const emitChanged = (
    task: TaskRecord,
    change: TaskChangedEvent["change"],
    sessionId?: string,
    who?: { actor: "session" | "operator" | "system"; actorId: string },
    taskIds?: string[],
  ): void => {
    const by = who ?? (sessionId
      ? { actor: "session" as const, actorId: sessionId }
      : { actor: "operator" as const, actorId: "operator" })
    sessionEvents.emit({
      type: "task:changed",
      taskId: task.taskId,
      boardId: task.boardId,
      change,
      status: task.status,
      rev: task.rev,
      ...(sessionId ? { sessionId } : {}),
      actor: by.actor,
      actorId: by.actorId,
      ...(taskIds ? { taskIds } : {}),
      ts: new Date().toISOString(),
    })
  }
  const systemActor = { actor: "system" as const, actorId: "system" }

  const touch = (task: TaskRecord): void => {
    task.rev++
    task.updatedAt = new Date().toISOString()
  }

  const notFound = (taskId: string): TaskWriteResult => ({
    ok: false,
    conflict: false,
    error: `task "${taskId}" not found`,
  })

  /** Look up a task the caller may see. Inaccessible reads as absent — no
   *  information leak about a sibling tree's board (the policy-tools rule). */
  const lookup = (taskId: string, caller: TaskCaller): TaskRecord | undefined => {
    const task = tasks.get(taskId)
    if (!task) return undefined
    if (!canAccessBoard(caller, task.boardId)) return undefined
    return task
  }

  const setMeta = (task: TaskRecord, key: string, value: string): void => {
    task.meta = { ...(task.meta ?? {}), [key]: value }
  }

  /** The single writer of `closedReason`. */
  const setClosedReason = (task: TaskRecord, reason: TaskClosedReason): void => {
    task.closedReason = reason
  }

  /** The task is being taken again: forget why/when it was released. */
  const clearReleased = (task: TaskRecord): void => {
    if (!task.meta) return
    const { releasedReason: _r, releasedAt: _a, ...rest } = task.meta
    task.meta = rest
  }

  /** A read copy carrying the derived `readiness`. */
  const withReadiness = (task: TaskRecord): TaskRecord => ({
    ...task,
    readiness: readiness(task.blockedBy, id => tasks.get(id)?.status),
  })

  /** Shared release bookkeeping: drop owner/claim, stamp why/when; returns the former owner. */
  const markReleased = (task: TaskRecord, reason: string): string | undefined => {
    const former = task.owner
    delete task.claimedBy; delete task.owner
    setMeta(task, "releasedReason", reason); setMeta(task, "releasedAt", new Date().toISOString())
    return former
  }

  /** Release an in_progress task back to `pending` (owner death / boot). */
  const releaseTask = (task: TaskRecord, reason: string, announce: boolean): void => {
    const dead = markReleased(task, reason)
    task.status = "pending"
    touch(task)
    if (announce) emitChanged(task, "released", dead, systemActor)
    schedulePersist()
  }

  // ── boot recovery ────────────────────────────────────────────────
  // Load as-is; the ONLY mutation is releasing orphaned in_progress owners
  // whose session did not survive the restart. Never fail them — tasks are
  // intent, not runs. Silent (no events): nothing changed that a subscriber
  // saw happen, mirroring the activity projector's silent prime.
  //
  // The `status !== "in_progress"` guard is also the E1b "no release while
  // waiting" rule: an `awaiting_approval` task's owner survives a daemon
  // restart untouched — it is a DIFFERENT status, not in_progress, so it
  // never enters this loop. Deliberate, not incidental.

  for (const task of tasks.values()) {
    if (task.status !== "in_progress") continue
    if (!task.owner || NON_SESSION_OWNERS.includes(task.owner)) continue
    const desc = registry.get(task.owner)
    const alive =
      !!desc && (desc.status === "running" || desc.status === "starting")
    if (!alive) releaseTask(task, "daemon-restart", false)
  }

  // ── owner-death release (passive liveness) ───────────────────────
  // Same E1b guard as boot recovery above: `status !== "in_progress"` skips
  // an `awaiting_approval` task even if its owner just exited — it is not
  // released while a human decision is outstanding.

  const unsubscribeExited = sessionEvents.on("session:exited", ev => {
    for (const task of tasks.values()) {
      if (task.status !== "in_progress") continue
      if (task.owner !== ev.sessionId) continue
      releaseTask(
        task,
        ev.reason === "daemon-restart" ? "daemon-restart" : "owner-session-exited",
        true,
      )
    }
  })

  // ── approval gate settlement (E1b) ────────────────────────────────
  // A SYSTEM transition, like the Tier-1 verify settle below — not subject
  // to update()'s ACL. Only a task still `awaiting_approval` reacts; a task
  // that already moved on (manually reverted to in_progress, cancelled) is
  // left alone, same stale-outcome guard `settleVerify` uses.

  const unsubscribeApprovalDecided = sessionEvents.on(
    "approval:decided",
    (ev: ApprovalDecidedEvent) => {
      for (const task of tasks.values()) {
        if (task.status !== "awaiting_approval") continue
        if (!task.approvalIds?.includes(ev.approvalId)) continue
        if (ev.decision === "approved") {
          task.status = "in_progress"
        } else {
          task.status = "cancelled"
          task.closedAt = new Date().toISOString()
          setClosedReason(task, "denied")
        }
        touch(task)
        emitChanged(task, "status", undefined, systemActor)
        schedulePersist()
      }
    },
  )

  // ── Tier-1 verification (background) ─────────────────────────────

  const settleVerify = (taskId: string, outcome: TaskGateOutcome): void => {
    verifying.delete(taskId)
    const task = tasks.get(taskId)
    if (!task) return
    // The task may have moved while the gate ran (released on owner death,
    // cancelled by the creator). A stale outcome must not resurrect it.
    if (task.status !== "in_progress") return
    let announceAfter = false
    if (outcome.passed) {
      task.status = "done"
      task.verification = {
        kind: "gate",
        ...(outcome.policyId ? { policyId: outcome.policyId } : {}),
        ...(outcome.exitCode !== undefined ? { exitCode: outcome.exitCode } : {}),
        ts: new Date().toISOString(),
      }
      delete task.lastVerifyError
      task.closedAt = new Date().toISOString()
      announceAfter = true
    } else {
      task.lastVerifyError =
        outcome.error ?? `verify gate failed (exit ${outcome.exitCode ?? "?"})`
    }
    touch(task)
    // Red or green, announce — a supervisor's own onFail nudge reacts to
    // the red one.
    emitChanged(task, "status", undefined, systemActor)
    if (announceAfter) announceUnblocked(new Map([[taskId, "in_progress"]]))
    schedulePersist()
  }

  const kickVerify = (task: TaskRecord): void => {
    const gate = task.verify
    if (!gate) return
    verifying.add(task.taskId)
    const ownerSessionId =
      task.owner && !NON_SESSION_OWNERS.includes(task.owner)
        ? task.owner
        : undefined
    const cwd = ownerSessionId ? registry.get(ownerSessionId)?.cwd : undefined
    void gateRunner({
      gate,
      ...(ownerSessionId ? { ownerSessionId } : {}),
      ...(cwd ? { cwd } : {}),
    })
      .catch((err: unknown): TaskGateOutcome => ({
        passed: false,
        error: err instanceof Error ? err.message : String(err),
      }))
      .then(outcome => settleVerify(task.taskId, outcome))
  }

  // ── status transitions ───────────────────────────────────────────

  const ALLOWED_TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
    pending: ["in_progress", "cancelled"],
    in_progress: ["pending", "done", "failed", "cancelled", "awaiting_approval"],
    // Manual escape hatches alongside the system-driven approval:decided
    // transition below: back to in_progress (abandon the wait), or a
    // manager cancel — same as any other open status.
    awaiting_approval: ["in_progress", "cancelled"],
    // done → pending is the explicit reopen verb (manager-only, checked
    // separately); failed/cancelled are terminal in v1.
    done: ["pending"],
    failed: [],
    cancelled: [],
  }

  // ── verbs ────────────────────────────────────────────────────────

  const create = (input: TaskCreateInput, caller: TaskCaller): TaskWriteResult => {
    if (typeof input.title !== "string" || input.title.trim().length === 0) {
      return { ok: false, conflict: false, error: "task_create requires a non-empty title" }
    }
    const boardId = resolveBoardId(caller, input.boardId)
    if (!canAccessBoard(caller, boardId)) {
      return { ok: false, conflict: false, error: `board "${boardId}" is outside the caller's lineage` }
    }
    let expiresAt: string | undefined
    if (input.expiresAt !== undefined) {
      const ms = Date.parse(input.expiresAt)
      if (Number.isNaN(ms)) {
        return { ok: false, conflict: false, error: "expiresAt must be an ISO date" }
      }
      expiresAt = new Date(ms).toISOString()
    }
    if (input.idempotencyKey) {
      for (const prior of tasks.values()) {
        if (prior.boardId !== boardId || prior.idempotencyKey !== input.idempotencyKey) continue
        if (!isClosedTaskStatus(prior.status)) return { ok: true, task: prior, existing: true }
        return {
          ok: false,
          conflict: false,
          code: "idempotency_key_closed",
          error: `idempotency_key_closed: task "${prior.taskId}" with this key is ${prior.status}`,
          taskId: prior.taskId,
          status: prior.status,
        }
      }
    }
    const now = new Date().toISOString()
    const task: TaskRecord = {
      taskId: `task_${randomUUID().slice(0, 8)}`,
      boardId,
      title: input.title.trim(),
      ...(input.description !== undefined ? { description: input.description } : {}),
      status: "pending",
      ...(input.owner !== undefined ? { owner: input.owner } : {}),
      createdBy: callerId(caller),
      ...(input.blockedBy && input.blockedBy.length > 0 ? { blockedBy: [...input.blockedBy] } : {}),
      ...(input.verify !== undefined ? { verify: input.verify } : {}),
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      rev: 0,
      createdAt: now,
      updatedAt: now,
      ...(input.meta !== undefined ? { meta: { ...input.meta } } : {}),
    }
    const newBoard = ![...tasks.values()].some(t => t.boardId === boardId)
    tasks.set(task.taskId, task)
    emitChanged(task, "created", caller.kind === "session" ? caller.sessionId : undefined)
    opts.burst?.onCreate(task, caller, newBoard) // burst alert hook (task-burst-monitor.ts); never throws
    schedulePersist()
    return { ok: true, task }
  }

  const list = (
    filter: TaskListFilter | undefined,
    caller: TaskCaller,
  ): TaskRecord[] => {
    const boardId = resolveBoardId(caller, filter?.boardId)
    if (!canAccessBoard(caller, boardId)) return []
    const includeClosed =
      filter?.includeClosed === true ||
      (filter?.status !== undefined && isClosedTaskStatus(filter.status))
    return Array.from(tasks.values())
      .filter(t => t.boardId === boardId)
      .filter(t => (filter?.status !== undefined ? t.status === filter.status : true))
      .filter(t => includeClosed || !isClosedTaskStatus(t.status))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map(withReadiness)
  }

  const claim = (input: TaskClaimInput, caller: TaskCaller): TaskWriteResult => {
    const task = lookup(input.taskId, caller)
    if (!task) return notFound(input.taskId)
    // The CAS: owner must be ABSENT and rev must match. A lost race — either
    // shape — answers with the current record so the caller rebases instead
    // of double-assigning.
    if (input.rev !== task.rev || task.owner !== undefined) {
      return { ok: false, conflict: true, current: task }
    }
    if (task.status !== "pending") {
      return {
        ok: false,
        conflict: false,
        error: `cannot claim a ${task.status} task`,
      }
    }
    task.owner = callerId(caller)
    task.status = "in_progress"
    clearReleased(task)
    if (caller.kind === "session") {
      task.claimedBy = caller.sessionId
      task.sessions = [...(task.sessions ?? []), caller.sessionId]
    }
    touch(task)
    emitChanged(task, "claimed", caller.kind === "session" ? caller.sessionId : undefined)
    schedulePersist()
    return { ok: true, task }
  }

  const update = (input: TaskUpdateInput, caller: TaskCaller): TaskWriteResult => {
    const task = lookup(input.taskId, caller)
    if (!task) return notFound(input.taskId)
    if (input.rev !== task.rev) {
      return { ok: false, conflict: true, current: task }
    }

    const manager = isManager(caller, task)
    const owner = isOwner(caller, task)
    if (!manager && !owner) {
      return {
        ok: false,
        conflict: false,
        error:
          "only the task's owner, its creator, or the operator may update it",
      }
    }

    // Manager-only edits: title/description/blockedBy + owner reassignment.
    const wantsFieldEdit =
      input.title !== undefined ||
      input.description !== undefined ||
      input.blockedBy !== undefined
    const wantsReassign = typeof input.owner === "string"
    if ((wantsFieldEdit || wantsReassign) && !manager) {
      return {
        ok: false,
        conflict: false,
        error:
          "only the creator or the operator may edit fields or reassign the owner",
      }
    }
    const wantsRelease = input.owner === null
    if (wantsRelease && !owner && !manager) {
      return {
        ok: false,
        conflict: false,
        error: "only the owner, the creator, or the operator may release a task",
      }
    }
    const wantsStatus = input.status !== undefined && input.status !== task.status
    if (wantsRelease && wantsStatus) {
      // A release already implies its own status move (in_progress →
      // pending) — combining it with an explicit transition is ambiguous.
      return {
        ok: false,
        conflict: false,
        error: "owner:null (release) cannot be combined with a status change",
      }
    }

    // ── status transition (validated + two-tier done) ──────────────
    // Every refusal above/below happens BEFORE any mutation, so a rejected
    // write leaves the record byte-identical (and its rev untouched).
    if (wantsStatus && input.status !== undefined) {
      const target = input.status
      if (!ALLOWED_TRANSITIONS[task.status].includes(target)) {
        const allowed = ALLOWED_TRANSITIONS[task.status]
        const hint =
          task.status === "pending"
            ? ` A task must be claimed first (task_claim, or task_update status in_progress), then moved from in_progress to ${target}.`
            : ""
        return {
          ok: false,
          conflict: false,
          error:
            `invalid transition ${task.status} → ${target}: allowed from ${task.status}: ` +
            `${allowed.length > 0 ? allowed.join(", ") : "none (terminal status)"}.${hint}`,
        }
      }
      // cancel + reopen are manager verbs.
      if (target === "cancelled" && !manager) {
        return {
          ok: false,
          conflict: false,
          error: "only the creator or the operator may cancel a task",
        }
      }
      const isReopen = task.status === "done" && target === "pending"
      if (isReopen && !manager) {
        return {
          ok: false,
          conflict: false,
          error: "only the creator or the operator may reopen a done task",
        }
      }
      // A reassignment riding along applies first, so
      // `{owner:"sess_x", status:"in_progress"}` works in one write.
      const ownerAfter = wantsReassign && typeof input.owner === "string"
        ? input.owner
        : task.owner
      if (target === "in_progress" && ownerAfter === undefined) {
        return {
          ok: false,
          conflict: false,
          error: "cannot start an unowned task — claim it first (task_claim)",
        }
      }
      if (target === "awaiting_approval") {
        // A link riding along in the same write counts — same one-write
        // convenience as the reassign-then-start case above.
        const approvalIdsAfter = input.approvalIds ?? task.approvalIds
        if (!approvalIdsAfter || approvalIdsAfter.length === 0) {
          return {
            ok: false,
            conflict: false,
            error: "cannot enter awaiting_approval with no linked approvalIds",
          }
        }
      }

      // Remaining done-tier validations — still no mutation yet.
      let evidenceVerification: TaskVerification | undefined
      if (target === "done") {
        if (verifying.has(task.taskId)) {
          return {
            ok: false,
            conflict: false,
            error: "a verify gate is already running for this task",
          }
        }
        if (input.evidence) {
          // Evidence shortcut: an already-passed policy closes the task
          // without re-running anything.
          const policyId = input.evidence.policyId
          const state = supervisor.getStatus(policyId)
          const gatePassed =
            !!state &&
            state.status === "done" &&
            (state.lastGate === undefined || state.lastGate.exitCode === 0)
          if (!gatePassed) {
            return {
              ok: false,
              conflict: false,
              error: `evidence policy "${policyId}" is not a passed gate`,
            }
          }
          evidenceVerification = {
            kind: "gate",
            policyId,
            ...(state.lastGate ? { exitCode: state.lastGate.exitCode } : {}),
            ts: new Date().toISOString(),
          }
        }
      }

      // ── everything validated — apply, in order: reassign → reopen
      // bookkeeping → the transition itself.
      if (wantsReassign && typeof input.owner === "string") {
        delete task.claimedBy
        task.owner = input.owner
        clearReleased(task)
        // Only session owners land in the sessions[] edge — "human"/
        // "operator" aren't sessions Activity could ever join on.
        if (!NON_SESSION_OWNERS.includes(input.owner)) {
          task.sessions = [...(task.sessions ?? []), input.owner]
        }
      }
      if (isReopen) {
        // No silent resurrection: record who reopened, clear the closed
        // state.
        setMeta(task, "reopenedBy", callerId(caller))
        for (const k of ["closedAt", "verification", "closedReason", "hold"] as const) delete task[k]
        if (task.meta) task.meta = Object.fromEntries(Object.entries(task.meta).filter(([k]) => k !== "systemReason"))
      }

      if (target === "done") {
        if (evidenceVerification) {
          task.verification = evidenceVerification
        } else if (task.verify) {
          // Tier 1: a done report does NOT transition — the gate decides,
          // in the background (see the module docblock for why inline
          // awaiting would deadlock on the owner's own turn). Edits riding
          // along still land (and bump rev, keeping the CAS honest); the
          // status answer arrives later as its own `task:changed`.
          const hadSideEdits =
            wantsReassign ||
            input.title !== undefined ||
            input.description !== undefined ||
            input.blockedBy !== undefined ||
            input.note !== undefined ||
            input.approvalIds !== undefined ||
            input.artifacts !== undefined ||
            input.hold !== undefined
          applySideEdits(task, input)
          if (hadSideEdits) {
            touch(task)
            emitChanged(
              task,
              input.hold !== undefined ? "flagged" : "edited",
              caller.kind === "session" ? caller.sessionId : undefined,
            )
          }
          kickVerify(task)
          schedulePersist()
          return { ok: true, task, verifying: true }
        } else {
          // Tier 0: accepted, honestly labeled.
          task.verification =
            caller.kind === "session"
              ? { kind: "self-report", by: caller.sessionId, ts: new Date().toISOString() }
              : { kind: "human", ts: new Date().toISOString() }
        }
        delete task.lastVerifyError
      }

      const prevStatus = task.status
      const didDrop = prevStatus === "in_progress" && target === "pending" && !wantsReassign
      const former = didDrop ? markReleased(task, "released") : undefined
      task.status = target
      if (isClosedTaskStatus(target)) {
        task.closedAt = new Date().toISOString()
      }
      applySideEdits(task, input)
      touch(task)
      emitChanged(
        task,
        didDrop ? "released" : "status",
        former ?? (caller.kind === "session" ? caller.sessionId : undefined),
      )
      if (target === "done") announceUnblocked(new Map([[task.taskId, prevStatus]]))
      schedulePersist()
      return { ok: true, task }
    }

    // ── release (owner:null) ───────────────────────────────────────
    if (wantsRelease && task.owner !== undefined) {
      const released = markReleased(task, "released")
      if (task.status === "in_progress") task.status = "pending"
      applySideEdits(task, input)
      touch(task)
      emitChanged(task, "released", released)
      schedulePersist()
      return { ok: true, task }
    }

    // ── plain edit (fields / reassign / note) ──────────────────────
    if (wantsReassign && typeof input.owner === "string") {
      delete task.claimedBy
      task.owner = input.owner
      clearReleased(task)
      // Only session owners land in the sessions[] edge — "human"/"operator"
      // aren't sessions the Activity projector could ever join on.
      if (!NON_SESSION_OWNERS.includes(input.owner)) {
        task.sessions = [...(task.sessions ?? []), input.owner]
      }
    }
    applySideEdits(task, input)
    touch(task)
    emitChanged(
      task,
      input.hold !== undefined ? "flagged" : "edited",
      caller.kind === "session" ? caller.sessionId : undefined,
    )
    schedulePersist()
    return { ok: true, task }
  }

  // ── system writes (in-process only) — see task-ledger-system.ts ──
  const { applySystem, applySystemBatch, applySystemNote, announceUnblocked } = createSystemWriter({
    tasks, actorId: systemActorId, touch, setMeta, setClosedReason, markReleased, persist: schedulePersist,
    emit: (task, change, taskIds) => emitChanged(task, change, undefined, { ...systemActor, actorId: systemActorId }, taskIds),
  })

  const links = createLinkWriter({ tasks, lookup, claim, spawnedFor: id => registry.get(id)?.meta?.taskId, touch, emit: t => emitChanged(t, "edited", undefined, systemActor), persist: schedulePersist })

  // ── linkApproval ─────────────────────────────────────────────────

  const linkApproval = (
    taskId: string,
    approvalId: string,
    caller: TaskCaller,
  ): TaskWriteResult => {
    const task = lookup(taskId, caller)
    if (!task) return notFound(taskId)
    const manager = isManager(caller, task)
    const owner = isOwner(caller, task)
    if (!manager && !owner) {
      return {
        ok: false,
        conflict: false,
        error: "only the task's owner, its creator, or the operator may link an approval",
      }
    }
    if (task.status !== "in_progress" && task.status !== "awaiting_approval") {
      return {
        ok: false,
        conflict: false,
        error: `cannot link an approval to a ${task.status} task`,
      }
    }
    if (!task.approvalIds?.includes(approvalId)) {
      task.approvalIds = [...(task.approvalIds ?? []), approvalId]
    }
    const enteringWait = task.status !== "awaiting_approval"
    if (enteringWait) task.status = "awaiting_approval"
    touch(task)
    emitChanged(
      task,
      enteringWait ? "status" : "edited",
      caller.kind === "session" ? caller.sessionId : undefined,
    )
    schedulePersist()
    return { ok: true, task }
  }

  /** Non-status field edits shared by every accepted write path. ACL was
   *  already checked by the caller. */
  const applySideEdits = (task: TaskRecord, input: TaskUpdateInput): void => {
    if (input.title !== undefined && input.title.trim().length > 0) {
      task.title = input.title.trim()
    }
    if (input.description !== undefined) task.description = input.description
    if (input.blockedBy !== undefined) task.blockedBy = [...input.blockedBy]
    if (input.note !== undefined) setMeta(task, "note", input.note)
    if (input.approvalIds !== undefined) task.approvalIds = [...input.approvalIds]
    if (input.artifacts !== undefined) task.artifacts = [...input.artifacts]
    if (input.hold === null) delete task.hold
    else if (input.hold !== undefined) {
      task.hold = { ...input.hold, since: new Date().toISOString() }
    }
  }

  return {
    create,
    list,
    get: (taskId, caller) => {
      const task = lookup(taskId, caller)
      return task ? withReadiness(task) : undefined
    },
    claim,
    update,
    applySystem, applySystemBatch, applySystemNote,
    ...links,
    linkApproval,
    resolveBoardId,
    snapshot: () => Array.from(tasks.values()),
    dispose() {
      if (disposed) return
      disposed = true
      opts.burst?.dispose()
      unsubscribeExited()
      unsubscribeApprovalDecided()
      if (persistTimer) {
        clearTimeout(persistTimer)
        persistTimer = null
      }
      if (persist) writeSnapshotSync()
    },
  }
}
