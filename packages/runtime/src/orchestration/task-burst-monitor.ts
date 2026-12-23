/**
 * Wiring of the pure burst detector (`task-burst.ts`): the ledger calls
 * {@link TaskBurstMonitor.onCreate} after a successful create; decisions come
 * back out as `task:burst` / `task:burst-ended` bus events. Best-effort and
 * non-blocking: a failure here never reaches the create that triggered it.
 *
 * Config: `defaults.tasks.burst` (`enabled`, `windowMs`, `boardRate`,
 * `globalRate`, `creatorRate`), re-read at most once a minute. Without
 * `persist` (tests) only the built-in defaults, or `config`, apply.
 */

import { loadConfig } from "../config/config.js"
import type { SessionEventBus } from "../sessions/event-bus.js"
import type { TaskCaller, TaskRecord } from "./task-ledger.js"
import {
  createTaskBurstDetector,
  DEFAULT_TASK_BURST_CONFIG,
  resolveTaskBurstConfig,
  type TaskBurstConfig,
  type TaskBurstDecision,
  type TaskBurstDetector,
} from "./task-burst.js"

export interface TaskBurstMonitor {
  /** Called by the ledger after a successful create; `newBoard`: no other task had been seen on that board. */
  onCreate(task: Pick<TaskRecord, "boardId" | "createdBy" | "title">, caller: TaskCaller, newBoard: boolean): void
  /** Stop the check timer and ignore later creates (ledger / gateway disposal). */
  dispose(): void
}

export interface TaskBurstMonitorOptions {
  sessionEvents: Pick<SessionEventBus, "emit">
  /** Read `defaults.tasks.burst` from `config.json` (production). */
  persist?: boolean
  /** Fixed config (tests); wins over `persist`. */
  config?: Partial<TaskBurstConfig>
  nowMs?: () => number
  /** How often the `burst-ended` check runs while a burst is active. Default 30 s. */
  checkEveryMs?: number
}

const CONFIG_REFRESH_MS = 60_000

export function createTaskBurstMonitor(opts: TaskBurstMonitorOptions): TaskBurstMonitor {
  const nowMs = opts.nowMs ?? Date.now
  let config: TaskBurstConfig = opts.config ? resolveTaskBurstConfig(opts.config) : DEFAULT_TASK_BURST_CONFIG
  let detector: TaskBurstDetector = createTaskBurstDetector(config)
  let timer: ReturnType<typeof setInterval> | null = null
  let loadedAt = 0
  let loading = false
  let disposed = false

  const publish = (decisions: TaskBurstDecision[]): void => {
    const ts = new Date(nowMs()).toISOString()
    for (const d of decisions) {
      try {
        if (d.kind === "burst") {
          opts.sessionEvents.emit({
            type: "task:burst",
            boardId: d.boardId,
            reason: d.reason,
            count: d.count,
            windowMs: d.windowMs,
            creators: d.creators,
            sampleTitles: d.sampleTitles,
            ts,
          })
        } else if (d.reason !== "new-board") {
          opts.sessionEvents.emit({
            type: "task:burst-ended",
            boardId: d.boardId,
            reason: d.reason,
            count: d.count,
            windowMs: d.windowMs,
            ts,
          })
        }
      } catch {
        // an event listener must never break task creation
      }
    }
  }

  const syncTimer = (): void => {
    if (detector.hasActive() && !timer) {
      timer = setInterval(() => {
        publish(detector.check(nowMs()))
        if (!detector.hasActive() && timer) {
          clearInterval(timer)
          timer = null
        }
      }, opts.checkEveryMs ?? 30_000)
      timer.unref?.()
    }
  }

  const refreshConfig = (): void => {
    if (opts.config || !opts.persist || loading || nowMs() - loadedAt < CONFIG_REFRESH_MS) return
    loading = true
    loadedAt = nowMs()
    void loadConfig()
      .then(cfg => {
        const next = resolveTaskBurstConfig(cfg.defaults?.tasks?.burst)
        // Keep the window state unless a threshold really changed.
        if (JSON.stringify(next) !== JSON.stringify(config)) {
          config = next
          detector = createTaskBurstDetector(config)
        }
      })
      .catch(() => undefined)
      .finally(() => {
        loading = false
      })
  }

  return {
    onCreate(task, caller, newBoard) {
      if (disposed) return
      try {
        refreshConfig()
        const ts = nowMs()
        publish(
          detector.observe({
            ts,
            boardId: task.boardId,
            creator: task.createdBy,
            title: task.title,
            byOperator: caller.kind === "operator" || caller.actsAsOperator === true || caller.delegateDescendant === true,
            newBoard,
          }),
        )
        syncTimer()
      } catch {
        // never block or fail a create
      }
    },
    dispose() {
      disposed = true
      if (timer) clearInterval(timer)
      timer = null
    },
  }
}
