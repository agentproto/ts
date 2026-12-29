/** Types of the external sandbox watchdog: runs OUTSIDE the box, so it still works when the box froze. */

export type BoxState = "running" | "paused" | "missing"

/** One measurement of the box. `control: "unreachable"` means THIS host could not reach the provider's
 *  control plane at all (asleep Mac, no network): the measurement says nothing about the box. */
export interface Probe {
  at: number
  control: "ok" | "unreachable"
  state?: BoxState
  /** In-box health command exit 0. Only measured while the box is running. */
  health?: boolean
  /** A fresh hold marker exists inside the box (activation / restore in progress). */
  boxHold?: boolean
  detail?: string
}

export interface WatchConfig {
  intervalMs: number
  /** Consecutive bad measurements before the box counts as down. */
  badLimit: number
  /** At most one restart per this window. */
  cooldownMs: number
  /** A gap between two ticks longer than this means THIS host slept: the streak is discarded. */
  sleepGapMs: number
}

export const DEFAULT_WATCH_CONFIG: WatchConfig = {
  intervalMs: 60_000,
  badLimit: 3,
  cooldownMs: 30 * 60_000,
  sleepGapMs: 150_000,
}

export type NoticeKind = "down" | "back" | "restart-failed" | "restart-skipped" | "missing"

export interface Notice {
  id: string
  kind: NoticeKind
  at: number
  sandboxId: string
  message: string
  attempts: number
}

export interface WatchState {
  status: "up" | "down" | "missing"
  /** The box was announced missing and has reappeared: its first healthy measurement is announced as back. */
  wasMissing?: boolean
  badStreak: number
  lastTickAt?: number
  lastRestartAt?: number
  downSince?: number
  /** Start of the current run of bad measurements. */
  firstBadAt?: number
  /** Notices not delivered yet: retried every tick, so a notifier outage never means silence. */
  outbox: Notice[]
}

export const EMPTY_STATE: WatchState = { status: "up", badStreak: 0, outbox: [] }

export type Action =
  | { type: "notice"; kind: "down" | "restart-skipped" | "missing" }
  | { type: "restart" }
  | { type: "confirm-back" }

export interface Decision {
  state: WatchState
  actions: Action[]
  reason: "hold" | "host-slept" | "inconclusive" | "good" | "bad" | "missing"
}

export interface RecoveryStep {
  name: string
  ok: boolean
  detail?: string
}
export interface RecoveryReport {
  ok: boolean
  steps: RecoveryStep[]
}
export interface BackCheck {
  health: boolean
  history: boolean
  detail?: string
}

/** Everything the loop needs from the provider; the e2b implementation is in `e2b-driver.ts`. */
export interface BoxDriver {
  probe(sandboxId: string): Promise<Probe>
  recover(sandboxId: string, state: BoxState | undefined): Promise<RecoveryReport>
  verifyBack(sandboxId: string): Promise<BackCheck>
}

export interface Notifier {
  send(notice: Notice): Promise<void>
}
