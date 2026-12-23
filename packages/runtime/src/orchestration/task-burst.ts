/**
 * Task-creation burst detector — a pure sliding window, no I/O.
 *
 * Fed one record per successful task create, it answers with `burst` /
 * `ended` decisions. It never blocks a create and never creates a task; the
 * wiring (`task-burst-monitor.ts`) turns decisions into bus events.
 *
 * Reasons:
 *   - `new-board`    the first task ever seen on a board (always fires);
 *   - `board-rate`   more than `boardRate` creations in the window on a board;
 *   - `global-rate`  more than `globalRate` creations in the window;
 *   - `creator-rate` the same creator made more than `creatorRate` in the window.
 *
 * `board-rate` and `creator-rate` ignore creations made by the operator or its
 * delegated sessions on an already-known board (plan waves are legitimate).
 *
 * Hysteresis: once a rate reason has alerted, it alerts again only after its
 * count dropped below half the threshold; that drop emits one `ended`.
 */

export type TaskBurstReason = "new-board" | "board-rate" | "global-rate" | "creator-rate"

export interface TaskBurstConfig {
  enabled: boolean
  /** Sliding window length in ms. */
  windowMs: number
  /** Creations on one board in the window above which `board-rate` fires. */
  boardRate: number
  /** Creations overall in the window above which `global-rate` fires. */
  globalRate: number
  /** Creations by one creator in the window above which `creator-rate` fires. */
  creatorRate: number
}

export const DEFAULT_TASK_BURST_CONFIG: TaskBurstConfig = {
  enabled: true,
  windowMs: 5 * 60_000,
  boardRate: 30,
  globalRate: 60,
  creatorRate: 30,
}

/** Merge a raw `defaults.tasks.burst` value over the defaults; junk is ignored. */
export function resolveTaskBurstConfig(raw: unknown): TaskBurstConfig {
  const out = { ...DEFAULT_TASK_BURST_CONFIG }
  if (!raw || typeof raw !== "object") return out
  const r = raw as Record<string, unknown>
  if (typeof r.enabled === "boolean") out.enabled = r.enabled
  const num = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined
  out.windowMs = num(r.windowMs) ?? out.windowMs
  out.boardRate = num(r.boardRate) ?? out.boardRate
  out.globalRate = num(r.globalRate) ?? out.globalRate
  out.creatorRate = num(r.creatorRate) ?? out.creatorRate
  return out
}

export interface TaskCreationRecord {
  /** Epoch ms of the create. */
  ts: number
  boardId: string
  /** `createdBy`: a session id or "operator". */
  creator: string
  title: string
  /** Made by the operator or one of its delegates. */
  byOperator: boolean
  /** No other task had ever been seen on this board. */
  newBoard: boolean
}

export interface TaskBurstDecision {
  kind: "burst" | "ended"
  reason: TaskBurstReason
  /** Null for `global-rate` and `creator-rate`. */
  boardId: string | null
  count: number
  windowMs: number
  creators: string[]
  sampleTitles: string[]
}

export interface TaskBurstDetector {
  /** Record one creation; returns the decisions it triggers. */
  observe(rec: TaskCreationRecord): TaskBurstDecision[]
  /** Re-evaluate at `nowMs` (no creation): returns `ended` decisions. */
  check(nowMs: number): TaskBurstDecision[]
  /** True while at least one rate reason is alerted (a timer is worth it). */
  hasActive(): boolean
}

const MAX_CREATORS = 10
const MAX_TITLES = 5

type Scope = { reason: Exclude<TaskBurstReason, "new-board">; boardId: string | null; creator?: string }

export function createTaskBurstDetector(config: TaskBurstConfig): TaskBurstDetector {
  let recs: TaskCreationRecord[] = []
  /** Alerted scopes (reason + board/creator), mapped to their scope. */
  const alerted = new Map<string, Scope>()

  const keyOf = (s: Scope): string => `${s.reason}\u0000${s.boardId ?? ""}\u0000${s.creator ?? ""}`
  const thresholdOf = (s: Scope): number =>
    s.reason === "board-rate" ? config.boardRate : s.reason === "global-rate" ? config.globalRate : config.creatorRate

  const prune = (nowMs: number): void => {
    const floor = nowMs - config.windowMs
    if (recs.length > 0 && recs[0]!.ts <= floor) recs = recs.filter(r => r.ts > floor)
  }

  const members = (s: Scope): TaskCreationRecord[] =>
    recs.filter(r => {
      // Operator work on a known board is a legitimate plan wave.
      if (s.reason !== "global-rate" && r.byOperator && !r.newBoard) return false
      if (s.reason === "board-rate") return r.boardId === s.boardId
      if (s.reason === "creator-rate") return r.creator === s.creator
      return true
    })

  const decide = (kind: "burst" | "ended", s: Scope, group: TaskCreationRecord[]): TaskBurstDecision => ({
    kind,
    reason: s.reason,
    boardId: s.boardId,
    count: group.length,
    windowMs: config.windowMs,
    creators: [...new Set(group.map(r => r.creator))].slice(0, MAX_CREATORS),
    sampleTitles: group.slice(0, MAX_TITLES).map(r => r.title),
  })

  const evaluate = (s: Scope, out: TaskBurstDecision[]): void => {
    const key = keyOf(s)
    const group = members(s)
    const threshold = thresholdOf(s)
    if (!alerted.has(key)) {
      if (group.length > threshold) {
        alerted.set(key, s)
        out.push(decide("burst", s, group))
      }
    } else if (group.length < threshold / 2) {
      alerted.delete(key)
      out.push(decide("ended", s, group))
    }
  }

  return {
    observe(rec) {
      const out: TaskBurstDecision[] = []
      if (!config.enabled) return out
      prune(rec.ts)
      recs.push(rec)
      if (rec.newBoard) {
        out.push({
          kind: "burst",
          reason: "new-board",
          boardId: rec.boardId,
          count: 1,
          windowMs: config.windowMs,
          creators: [rec.creator],
          sampleTitles: [rec.title],
        })
      }
      evaluate({ reason: "global-rate", boardId: null }, out)
      evaluate({ reason: "board-rate", boardId: rec.boardId }, out)
      evaluate({ reason: "creator-rate", boardId: null, creator: rec.creator }, out)
      // Other alerted scopes may have cooled down meanwhile.
      for (const s of [...alerted.values()]) {
        if (s.reason === "board-rate" && s.boardId === rec.boardId) continue
        if (s.reason === "creator-rate" && s.creator === rec.creator) continue
        if (s.reason === "global-rate") continue
        evaluate(s, out)
      }
      return out
    },
    check(nowMs) {
      const out: TaskBurstDecision[] = []
      if (alerted.size === 0) return out
      prune(nowMs)
      for (const s of [...alerted.values()]) evaluate(s, out)
      return out
    },
    hasActive: () => alerted.size > 0,
  }
}
