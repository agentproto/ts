/**
 * Task steward: keeps the task ledger honest from events, with no model call.
 *
 * It listens to the session bus (`pr:settled`, `session:exited`,
 * `task:changed`), asks the pure rules (`task-steward-rules.ts`) what should
 * happen, journals every decision to `task-steward.jsonl` and, in `apply`
 * mode only, writes through the ledger's `applySystem*` verbs (the ledger's
 * `systemActorId` is `steward`, so every write is attributable and the follow
 * routing keeps it out of `task-changed` wakes). Moves are grouped per board
 * into one `task:digest` per window.
 *
 * One pass at a time. A decision carries the `rev` it was taken at; a write
 * that finds the task moved is journaled `stale` and never retried blindly.
 * The same occurrence (`taskId|rule|evidence`) is never applied twice, even
 * across a restart: the applied-key index is rebuilt from the journal.
 */

import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, renameSync, statSync } from "node:fs"
import { join } from "node:path"
import { appendLineDurableSync, ensurePrivateFileModeSync } from "../durable-file.js"

import { agentprotoHome } from "../agentproto-home.js"
import { loadConfig } from "../config/config.js"
import { resolveTaskStewardConfig, type TaskStewardDefaults } from "../config/task-steward-config.js"
import { isRetired } from "../automation/session-retirement.js"
import type { SessionEventBus } from "../sessions/event-bus.js"
import type { SessionsRegistry } from "../sessions/types.js"
import type { TaskLedger, TaskRecord } from "./task-ledger.js"
import type { TaskSystemWriter } from "./task-ledger-types.js"
import {
  DEFAULT_TASK_STEWARD_CONFIG,
  decideTaskSteward,
  type TaskStewardConfig,
  type TaskStewardEffect,
  type TaskStewardRule,
  type TaskStewardTrigger,
} from "./task-steward-rules.js"
import { decideTaskSweep, type SweepSession } from "./task-steward-sweep-rules.js"

export type TaskStewardOutcome = "applied" | "dry-run" | "stale" | "skipped"

export interface TaskStewardJournalLine {
  ts: string
  mode: TaskStewardConfig["mode"]
  outcome: TaskStewardOutcome
  rule: TaskStewardRule
  effect: TaskStewardEffect["type"]
  key: string
  taskId: string
  boardId: string
  before: string
  after?: string
  evidence: string[]
  detail?: string
}

export interface TaskStewardStatus {
  mode: TaskStewardConfig["mode"]
  lastDigest?: { ts: string; boardId: string; closed: number; flagged: number; unblocked: number }
  counters: Record<string, Partial<Record<TaskStewardOutcome, number>>>
  journal: TaskStewardJournalLine[]
}

export interface TaskStewardHandle {
  /** The effects a trigger asks for, over copies of the current tasks. */
  decide(trigger: TaskStewardTrigger, config: TaskStewardConfig): TaskStewardEffect[]
  /** Journal and (in `apply` mode) write the effects. Synchronous. */
  apply(effects: readonly TaskStewardEffect[], config: TaskStewardConfig): void
  /** Emit the pending digests now (one per board that moved). */
  flushDigest(): void
  /** Run one daily sweep (stale, expired, finished lineages) now, serialized with the event passes. */
  sweep(): Promise<void>
  /** Resolves once every queued pass has run. */
  idle(): Promise<void>
  status(limit?: number): Promise<TaskStewardStatus>
  dispose(): void
}

export interface TaskStewardDeps {
  ledger: Pick<TaskLedger, "snapshot"> & Pick<TaskSystemWriter, "applySystem" | "applySystemNote">
  events: Pick<SessionEventBus, "on" | "emit">
  /** Read per pass. Default: `defaults.tasks.steward` from `config.json`. */
  loadConfig?: () => Promise<TaskStewardConfig>
  /** Default: `<agentproto home>/task-steward.jsonl`. */
  journalPath?: string
  now?: () => number
  /** How often the duplicate scan runs, 0 = never. Default 10 minutes. */
  scanIntervalMs?: number
  /** Session lineage source for the sweep's `tree:*` rules. Without it those boards are left alone. */
  sessions?: Pick<SessionsRegistry, "list">
  /** How often the sweep runs, 0 = never. Default one day, and 0 when the scan is off. */
  sweepIntervalMs?: number
}

/** Read per pass: an unreadable config keeps the safe default (dry-run). */
export async function loadTaskStewardConfig(
  loadCfg: () => Promise<{ defaults?: { tasks?: { steward?: TaskStewardDefaults } } }> = loadConfig,
): Promise<TaskStewardConfig> {
  try {
    return resolveTaskStewardConfig((await loadCfg()).defaults?.tasks?.steward)
  } catch {
    return DEFAULT_TASK_STEWARD_CONFIG
  }
}

const DEFAULT_SCAN_INTERVAL_MS = 10 * 60_000
const DEFAULT_SWEEP_INTERVAL_MS = 86_400_000
/** Examples listed per board in a sweep digest; the counts carry the rest. */
const SWEEP_DIGEST_EXAMPLES = 5
/** Journal bytes read back for the counters and for a status call. */
const JOURNAL_READ_BYTES = 1024 * 1024
/** A journal over this size is rotated to `<path>.1` at startup or before the next append. */
const JOURNAL_ROTATE_BYTES = 8 * 1024 * 1024

const handles = new WeakMap<object, TaskStewardHandle>()
/** Attach a steward to its ledger so the status tool can find it. */
export function attachTaskSteward(ledger: object, handle: TaskStewardHandle): void {
  handles.set(ledger, handle)
}
export { TASK_STEWARD_ACTOR_ID } from "./task-steward-rules.js"

/** Create the steward on a ledger's own bus and make it findable by `task_steward_status`. */
export function startTaskSteward(ledger: TaskStewardDeps["ledger"], events: TaskStewardDeps["events"], sessions?: TaskStewardDeps["sessions"]): TaskStewardHandle {
  const steward = createTaskSteward({ ledger, events, ...(sessions ? { sessions } : {}) })
  attachTaskSteward(ledger, steward)
  return steward
}

export function taskStewardOf(ledger: object | undefined): TaskStewardHandle | undefined {
  return ledger ? handles.get(ledger) : undefined
}

/** The last `bytes` bytes of a file, from a line boundary; the whole file when it is smaller. */
function readTail(path: string, bytes: number): string {
  if (!existsSync(path)) return ""
  let fd: number | undefined
  try {
    fd = openSync(path, "r")
    const size = fstatSync(fd).size
    const start = Math.max(0, size - bytes)
    const buf = Buffer.alloc(size - start)
    readSync(fd, buf, 0, buf.length, start)
    const text = buf.toString("utf8")
    return start === 0 ? text : text.slice(text.indexOf("\n") + 1)
  } catch {
    return ""
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function readJournal(path: string, bytes = JOURNAL_READ_BYTES): TaskStewardJournalLine[] {
  const out: TaskStewardJournalLine[] = []
  for (const line of readTail(path, bytes).split("\n")) {
    if (!line) continue
    try {
      const v = JSON.parse(line) as TaskStewardJournalLine
      if (typeof v.key === "string" && typeof v.outcome === "string") out.push(v)
    } catch {
      // A torn line is skipped.
    }
  }
  return out
}

/** The applied keys, one per line: compact, append-only, read whole at startup. */
function readKeys(path: string): string[] {
  try {
    return readFileSync(path, "utf8").split("\n").filter(Boolean)
  } catch {
    return []
  }
}

interface Bucket {
  closed: Set<string>
  flagged: Map<string, string>
  unblocked: Set<string>
}

export function createTaskSteward(deps: TaskStewardDeps): TaskStewardHandle {
  const { ledger, events } = deps
  const now = deps.now ?? Date.now
  const loadCfg = deps.loadConfig ?? (() => loadTaskStewardConfig())
  const journalPath = deps.journalPath ?? join(agentprotoHome(), "task-steward.jsonl")

  const applied = new Set<string>()
  const counters: TaskStewardStatus["counters"] = {}
  const bump = (rule: string, outcome: TaskStewardOutcome): void => {
    const row = (counters[rule] ??= {})
    row[outcome] = (row[outcome] ?? 0) + 1
  }
  // The applied keys live in their own file, never in a size-bounded read of the journal.
  const keysPath = `${journalPath.replace(/\.jsonl$/, "")}.keys`
  const rotateJournal = (): void => {
    try {
      const current = statSync(journalPath, { throwIfNoEntry: false })
      if (!current || current.size <= JOURNAL_ROTATE_BYTES) return
      const fd = openSync(journalPath, "r")
      try {
        ensurePrivateFileModeSync(fd)
        renameSync(journalPath, `${journalPath}.1`)
      } finally {
        closeSync(fd)
      }
    } catch {
      // Rotation is best effort.
    }
  }
  rotateJournal()
  for (const key of readKeys(keysPath)) applied.add(key)
  for (const line of readJournal(journalPath)) {
    if (line.outcome === "applied") applied.add(line.key) // a journal from before the key file
    bump(line.rule, line.outcome)
  }
  // Decisions already journaled in this run (dry-run and skipped ones repeat on every event).
  const seen = new Set<string>()
  let lastMode: TaskStewardConfig["mode"] = "dry-run"
  let lastDigest: TaskStewardStatus["lastDigest"]

  const journal = (e: TaskStewardEffect, config: TaskStewardConfig, outcome: TaskStewardOutcome, extra: { after?: string; detail?: string } = {}): void => {
    const line: TaskStewardJournalLine = {
      ts: new Date(now()).toISOString(),
      mode: config.mode,
      outcome,
      rule: e.rule,
      effect: e.type,
      key: e.key,
      taskId: e.taskId,
      boardId: e.boardId,
      before: e.before,
      ...(extra.after !== undefined ? { after: extra.after } : {}),
      evidence: e.evidence,
      ...(extra.detail !== undefined ? { detail: extra.detail } : {}),
    }
    bump(e.rule, outcome)
    try {
      rotateJournal()
      appendLineDurableSync(journalPath, JSON.stringify(line))
    } catch {
      // A journal that cannot be written must not stop the steward; an
      // applied write is still deduped in memory for this run.
    }
  }

  // ── digest ──────────────────────────────────────────────────────────
  const buckets = new Map<string, Bucket>()
  let digestTimer: ReturnType<typeof setTimeout> | undefined
  let digestWindowMs = 10 * 60_000

  const flushDigest = (): void => {
    if (digestTimer) clearTimeout(digestTimer)
    digestTimer = undefined
    for (const [boardId, b] of buckets) {
      if (b.closed.size + b.flagged.size + b.unblocked.size === 0) continue
      const ts = new Date(now()).toISOString()
      const flagged = [...b.flagged].map(([taskId, reason]) => ({ taskId, reason }))
      lastDigest = { ts, boardId, closed: b.closed.size, flagged: flagged.length, unblocked: b.unblocked.size }
      events.emit({ type: "task:digest", boardId, closed: [...b.closed], flagged, unblocked: [...b.unblocked], ts })
    }
    buckets.clear()
  }

  // The daily sweep reports once per board, capped, when its pass ends.
  let sweepBuckets: Map<string, { closed: string[]; flagged: Array<{ taskId: string; reason: string }>; moved: number }> | undefined
  const sweepDigest = (e: TaskStewardEffect): void => {
    const b = sweepBuckets!.get(e.boardId) ?? { closed: [], flagged: [], moved: 0 }
    sweepBuckets!.set(e.boardId, b)
    if (e.type === "cancel") b.closed.push(e.taskId)
    else if (e.type === "flag") b.flagged.push({ taskId: e.taskId, reason: e.reason })
    else if (e.type === "notice") b.flagged.push({ taskId: e.taskId, reason: e.reason })
    else if (e.type === "move") {
      b.moved++
      if (e.flagReason) b.flagged.push({ taskId: e.taskId, reason: e.flagReason })
    }
  }
  const flushSweepDigest = (): void => {
    const buckets = sweepBuckets
    sweepBuckets = undefined
    for (const [boardId, b] of buckets ?? []) {
      if (b.closed.length + b.flagged.length + b.moved === 0) continue
      const ts = new Date(now()).toISOString()
      const closed = b.closed.slice(0, SWEEP_DIGEST_EXAMPLES)
      const flagged = b.flagged.slice(0, SWEEP_DIGEST_EXAMPLES)
      lastDigest = { ts, boardId, closed: b.closed.length, flagged: b.flagged.length, unblocked: 0 }
      events.emit({ type: "task:digest", boardId, closed, flagged, unblocked: [], counts: { closed: b.closed.length, flagged: b.flagged.length, moved: b.moved }, ts })
    }
  }

  const digest = (e: TaskStewardEffect): void => {
    if (sweepBuckets) return sweepDigest(e)
    const b = buckets.get(e.boardId) ?? { closed: new Set(), flagged: new Map(), unblocked: new Set() }
    buckets.set(e.boardId, b)
    if (e.type === "close" || e.type === "cancel-duplicate") b.closed.add(e.taskId)
    else if (e.type === "unblock") b.unblocked.add(e.taskId)
    else if (e.type === "flag") b.flagged.set(e.taskId, e.reason)
    else if (e.type === "note") b.flagged.set(e.taskId, e.note)
    if (!digestTimer) {
      digestTimer = setTimeout(flushDigest, digestWindowMs)
      digestTimer.unref?.()
    }
  }

  // ── decide / apply ──────────────────────────────────────────────────
  const decide: TaskStewardHandle["decide"] = (trigger, config) =>
    // Copies: a decision must keep the `rev` it saw, never follow a live record.
    decideTaskSteward(trigger, ledger.snapshot().map((t): TaskRecord => ({ ...t })), config, now())

  const write = (e: Exclude<TaskStewardEffect, { type: "skip" }>): ReturnType<TaskSystemWriter["applySystem"]> | undefined => {
    switch (e.type) {
      case "close":
        return ledger.applySystem(e.taskId, { status: "done" }, { rev: e.rev, evidence: { source: "pr-merged", ref: e.evidenceRef }, reason: e.rule })
      case "cancel-duplicate":
        return ledger.applySystem(e.taskId, { status: "cancelled", closedReason: "duplicate" }, { rev: e.rev, reason: `duplicate of ${e.duplicateOf}` })
      case "note":
        return ledger.applySystemNote(e.taskId, { meta: { reviewNeeded: e.note }, ...(e.release ? { release: "session-ended" } : {}) }, { rev: e.rev })
      case "flag":
        return ledger.applySystemNote(e.taskId, { meta: { flagged: JSON.stringify({ reason: e.reason, since: new Date(now()).toISOString(), rule: e.rule }) } }, { rev: e.rev })
      case "cancel":
        return ledger.applySystem(e.taskId, { status: "cancelled", closedReason: e.closedReason }, { rev: e.rev, reason: e.rule })
      case "unflag":
        return ledger.applySystemNote(e.taskId, { meta: { flagged: "" } }, { rev: e.rev })
      case "move":
        return ledger.applySystemNote(
          e.taskId,
          { meta: e.flagReason ? { flagged: JSON.stringify({ reason: e.flagReason, since: new Date(now()).toISOString(), rule: e.rule }) } : {}, moveToBoard: e.toBoard },
          { rev: e.rev },
        )
      default:
        return undefined // an unblock or a notice is a notice: readiness is derived, nothing to write
    }
  }

  const apply: TaskStewardHandle["apply"] = (effects, config) => {
    lastMode = config.mode
    digestWindowMs = config.digestWindowMs
    if (config.mode === "off") return
    for (const e of effects) {
      if (applied.has(e.key)) continue
      if (e.type === "skip") {
        if (!seen.has(`skip|${e.key}`)) {
          seen.add(`skip|${e.key}`)
          journal(e, config, "skipped", { detail: e.reason })
        }
        continue
      }
      if (config.mode === "dry-run") {
        if (!seen.has(e.key)) {
          seen.add(e.key)
          journal(e, config, "dry-run")
        }
        continue
      }
      const res = write(e)
      if (res === undefined || res.ok) {
        applied.add(e.key)
        try {
          appendLineDurableSync(keysPath, e.key)
        } catch {
          // Deduped in memory for this run; the journal line still carries the key.
        }
        journal(e, config, "applied", { after: res?.ok ? res.task.status : e.before })
        digest(e)
      } else if (res.stale) {
        journal(e, config, "stale", { detail: res.reason })
      } else {
        journal(e, config, "skipped", { detail: res.error })
      }
    }
  }

  // ── serialized passes ───────────────────────────────────────────────
  let chain: Promise<void> = Promise.resolve()
  let scanQueued = false
  let disposed = false
  let sweepQueued = false
  const sweep = (): Promise<void> => {
    if (disposed) return chain
    if (!sweepQueued) {
      sweepQueued = true
      chain = chain.then(async () => {
        sweepQueued = false
        if (disposed) return
        try {
          const config = await loadCfg()
          lastMode = config.mode
          if (config.mode === "off") return
          const sessions = deps.sessions
          const snapshot: SweepSession[] = (sessions?.list({ includeArchived: true, includeCold: true }) ?? []).map(d => ({
            id: d.id,
            ...(d.parentSessionId !== undefined ? { parentSessionId: d.parentSessionId } : {}),
            status: d.status,
            startedAt: d.startedAt,
            ...(d.endedAt !== undefined ? { endedAt: d.endedAt } : {}),
            ...(d.lastActivityAt !== undefined ? { lastActivityAt: d.lastActivityAt } : {}),
            ...(d.keepAlive !== undefined ? { keepAlive: d.keepAlive } : {}),
            ...(d.resumable !== undefined ? { resumable: d.resumable } : {}),
            ...(d.endedReason !== undefined ? { endedReason: d.endedReason } : {}),
            ...(d.continuedTo !== undefined ? { continuedTo: d.continuedTo } : {}),
            ...(d.succeededBy !== undefined ? { succeededBy: d.succeededBy } : {}),
            ...(d.succeeds !== undefined ? { succeeds: d.succeeds } : {}),
            retired: isRetired(d),
          }))
          const tasks = ledger.snapshot().map((t): TaskRecord => ({ ...t }))
          const effects = decideTaskSweep({ tasks, sessions: snapshot, config, now: now(), lineageKnown: sessions !== undefined })
          sweepBuckets = new Map()
          try {
            apply(effects, config)
          } finally {
            flushSweepDigest()
          }
        } catch {
          // A failed sweep is dropped; the next one decides again.
        }
      })
    }
    return chain
  }
  const enqueue = (trigger: TaskStewardTrigger): void => {
    if (disposed) return
    if (trigger.kind === "scan") {
      if (scanQueued) return
      scanQueued = true
    }
    chain = chain.then(async () => {
      if (trigger.kind === "scan") scanQueued = false
      if (disposed) return
      try {
        const config = await loadCfg()
        lastMode = config.mode
        if (config.mode === "off") return
        apply(decide(trigger, config), config)
      } catch {
        // A failed pass is dropped; the next event decides again.
      }
    })
  }

  const unsubscribe = [
    events.on("pr:settled", ev => enqueue({ kind: "pr-settled", url: ev.url, state: ev.state })),
    events.on("session:exited", ev => enqueue({ kind: "session-ended", sessionId: ev.sessionId })),
    events.on("task:changed", ev => {
      enqueue({ kind: "task-closed", taskIds: ev.taskIds ?? [ev.taskId] })
      if (ev.change === "created") enqueue({ kind: "scan" })
    }),
  ]
  const scanEvery = deps.scanIntervalMs ?? DEFAULT_SCAN_INTERVAL_MS
  let scanTimer: ReturnType<typeof setInterval> | undefined
  if (scanEvery > 0) {
    scanTimer = setInterval(() => enqueue({ kind: "scan" }), scanEvery)
    scanTimer.unref?.()
    enqueue({ kind: "scan" })
  }
  const sweepEvery = deps.sweepIntervalMs ?? (scanEvery > 0 ? DEFAULT_SWEEP_INTERVAL_MS : 0)
  let sweepTimer: ReturnType<typeof setInterval> | undefined
  if (sweepEvery > 0) {
    sweepTimer = setInterval(() => void sweep(), sweepEvery)
    sweepTimer.unref?.()
    void sweep() // after the startup scan: same chain, queued behind it
  }

  return {
    decide,
    apply,
    flushDigest,
    sweep,
    idle: async () => {
      // A pass may enqueue nothing new, so one await of the tail is enough.
      await chain
    },
    async status(limit = 20) {
      const config = await loadCfg().catch(() => undefined)
      return {
        mode: config?.mode ?? lastMode,
        ...(lastDigest ? { lastDigest } : {}),
        counters,
        journal: limit <= 0 ? [] : readJournal(journalPath).slice(-Math.min(limit, 100)),
      }
    },
    dispose() {
      disposed = true
      for (const off of unsubscribe) off()
      if (scanTimer) clearInterval(scanTimer)
      if (sweepTimer) clearInterval(sweepTimer)
      flushDigest() // a window still open is reported, not dropped
    },
  }
}
