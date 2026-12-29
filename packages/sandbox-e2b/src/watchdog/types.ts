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
  /** Newest write the in-box stamp command reports (ms epoch), when a stamp command is configured. */
  lastWriteAt?: number
  /** Machine-readable cause, rendered through the message templates. `detail` stays the raw provider text. */
  reason?: "paused" | "health-failing" | "no-answer"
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
  /** A box still down this long after it was declared down gets one more notice asking for a human. */
  stillDownAfterMs: number
}

export const DEFAULT_WATCH_CONFIG: WatchConfig = {
  intervalMs: 60_000,
  badLimit: 3,
  cooldownMs: 30 * 60_000,
  sleepGapMs: 150_000,
  stillDownAfterMs: 15 * 60_000,
}

export type NoticeKind = "down" | "back" | "back-lost" | "back-unsure" | "restart-failed" | "still-down" | "missing"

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
  /** Last restart that actually paused or resumed the box: this is what the cooldown protects. */
  lastRestartAt?: number
  /** A restart that changed nothing (the pause was refused every time) may be retried sooner than the cooldown. */
  retryNotBefore?: number
  /** Consecutive restarts that changed nothing: sets the retry delay (it doubles). */
  untouchedFailures?: number
  /** When this outage was DECLARED (not when the first bad measurement was): the still-down delay counts from here. */
  downDeclaredAt?: number
  /** The "still down" notice of this outage was already queued. */
  stillDownNotified?: boolean
  downSince?: number
  /** Start of the current run of bad measurements. */
  firstBadAt?: number
  /** Last measurement that was healthy: anything written after it may be missing from a restored disk. */
  lastGoodAt?: number
  /** Newest in-box write seen by a healthy measurement (only with a stamp command). */
  lastWriteAt?: number
  /** Notices not delivered yet: retried every tick, so a notifier outage never means silence. */
  outbox: Notice[]
}

export const EMPTY_STATE: WatchState = { status: "up", badStreak: 0, outbox: [] }

export type Action =
  | { type: "notice"; kind: "down" | "missing" | "still-down" }
  | { type: "restart" }
  | { type: "confirm-back" }

export interface Decision {
  state: WatchState
  actions: Action[]
  reason: "hold" | "idle" | "host-slept" | "inconclusive" | "good" | "bad" | "missing"
}

export interface RecoveryStep {
  name: string
  ok: boolean
  detail?: string
}
export interface RecoveryReport {
  ok: boolean
  /** The box was really paused or resumed (as opposed to every attempt being refused): only then the cooldown applies. */
  touched?: boolean
  steps: RecoveryStep[]
  /** The watchdog itself paused the box successfully in this recovery, so the disk it resumed is current. */
  pausedByUs?: boolean
}
export interface BackCheck {
  health: boolean
  history: boolean
  /** Newest write on the disk that was resumed (ms epoch), when a stamp command is configured. */
  lastWriteAt?: number
  /** Health passed but the history command did not (rendered through the message templates). */
  historyFailing?: boolean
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
