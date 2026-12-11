/**
 * Exclusive lease ("bail"): at most one client holds a target at a time.
 *
 * Some servers accept a single connection and refuse the next one. A shared
 * lease cannot express that, so a target that declares itself exclusive goes
 * through a gate: the first caller gets the bail, the others are refused with a
 * retry hint until it is released. A bail is released by its holder, by the
 * disconnection of its session, or when it has been idle for too long, so a
 * crashed client can never lock a target forever.
 *
 * Time is an argument: nothing here starts a timer or reads a clock, except the default id
 * generator, which stamps ids with `Date.now()` (inject `newId` to avoid it).
 */

export interface Bail {
  id: string
  holder: string
  grantedAtMs: number
  /** Last time the holder showed activity (acquire, or a touch). */
  lastActivityMs: number
}

export type BailAcquire =
  | { ok: true; bail: Bail }
  | { ok: false; heldBy: string; retryAfterSeconds: number }

export interface BailGateOptions {
  /** A bail with no activity for this long is freed. Must be > 0. */
  idleTimeoutSeconds: number
  /** Id generator, injectable for tests. */
  newId?: () => string
}

export class BailGate {
  private held: Bail | undefined
  private readonly idleMs: number
  private readonly newId: () => string
  private seq = 0

  constructor(opts: BailGateOptions) {
    if (!(opts.idleTimeoutSeconds > 0)) throw new RangeError("idleTimeoutSeconds must be > 0")
    this.idleMs = opts.idleTimeoutSeconds * 1000
    this.newId = opts.newId ?? (() => `bail_${Date.now().toString(36)}_${(this.seq++).toString(36)}`)
  }

  /** The live bail, or undefined (an idle one is freed on the way). */
  current(nowMs: number): Bail | undefined {
    if (this.held && nowMs - this.held.lastActivityMs >= this.idleMs) this.held = undefined
    return this.held
  }

  /** Takes the bail if it is free. Refused while another holder (or the same one, on another connection) has it. */
  acquire(holder: string, nowMs: number): BailAcquire {
    const cur = this.current(nowMs)
    if (cur) {
      const left = Math.ceil((cur.lastActivityMs + this.idleMs - nowMs) / 1000)
      return { ok: false, heldBy: cur.holder, retryAfterSeconds: Math.max(1, left) }
    }
    const bail: Bail = { id: this.newId(), holder, grantedAtMs: nowMs, lastActivityMs: nowMs }
    this.held = bail
    return { ok: true, bail }
  }

  /** Records activity for the bail; false when it is no longer the holder's (released or expired). */
  touch(bailId: string, nowMs: number): boolean {
    const cur = this.current(nowMs)
    if (!cur || cur.id !== bailId) return false
    cur.lastActivityMs = nowMs
    return true
  }

  /** Frees the bail. Idempotent: false when it was not held under this id. */
  release(bailId: string): boolean {
    if (this.held?.id !== bailId) return false
    this.held = undefined
    return true
  }

  /** Milliseconds until the bail would be freed for idleness, or undefined when free. */
  idleRemainingMs(nowMs: number): number | undefined {
    const cur = this.current(nowMs)
    return cur ? cur.lastActivityMs + this.idleMs - nowMs : undefined
  }
}
