/**
 * Audio-in processor, barge-in half: caller speech over a turn that already
 * started talking.
 *
 * Owns the per-turn barge-in state (first audio, echo guard, run of caller
 * speech, the one-shot trigger) and the caller-level stats logged when the
 * turn ends. It only decides: the pipeline aborts the turn and purges.
 */

export interface BargeInSettings {
  enabled: boolean
  /** Continuous caller speech needed to cut the assistant off. */
  minSpeechMs: number
  /** Ignore speech this soon after audio (re)starts playing. */
  guardMs: number
  /** Frame RMS (int16 scale) that counts as caller speech. */
  rms: number
  /** A dip of this length does not break a run. */
  gapMs: number
}

export interface BargeInFire {
  speechMs: number
  peakRms: number
  /** Resolves the turn's voluntary-abort wait; call it last. */
  trigger: () => void
}

export class BargeInDetector {
  /** First outbound audio of the active turn (0 = none yet). */
  turnAudioAt = 0
  /** Last time audio (re)started playing from an empty queue. */
  guardFromAt = 0
  /** Start of the current run of caller speech (0 = none). */
  runStart = 0
  private lastLoudAt = 0
  private runPeak = 0
  private trigger: (() => void) | undefined
  /** Aborts the per-turn barge-in signal; set for the turn's lifetime. */
  abort: (() => void) | undefined
  // Caller-side audio levels over the turn, logged once when it ends so the
  // barge-in threshold can be calibrated on a real call.
  peakRms = 0
  softFrames = 0 // VAD speech (>= 500) below the barge-in threshold
  bargeFrames = 0 // frames at or above the barge-in threshold

  constructor(readonly settings: BargeInSettings) {}

  beginTurn(abort: () => void): void {
    this.abort = abort
    this.turnAudioAt = 0
    this.guardFromAt = 0
    this.runStart = 0
    this.lastLoudAt = 0
    this.peakRms = 0
    this.softFrames = 0
    this.bargeFrames = 0
  }

  arm(trigger: () => void): void {
    this.trigger = trigger
  }

  get armed(): boolean {
    return this.trigger !== undefined
  }

  endTurn(): void {
    this.trigger = undefined
    this.abort = undefined
    this.turnAudioAt = 0
    this.guardFromAt = 0
    this.runStart = 0
  }

  /** Playback (re)starts from an empty queue: a fresh echo guard. */
  restartGuard(now: number): void {
    this.guardFromAt = now
    this.runStart = 0
  }

  /** Consume the trigger (once per turn); undefined when already used. */
  takeTrigger(): (() => void) | undefined {
    const t = this.trigger
    this.trigger = undefined
    return t
  }

  /** Caller levels over the turn, for the log line. */
  recordFrame(level: number, loud: boolean): void {
    this.peakRms = Math.max(this.peakRms, level)
    if (level >= this.settings.rms) this.bargeFrames++
    else if (loud) this.softFrames++
  }

  /** Returns the fire when the run of caller speech is long enough (once per turn). */
  detect(level: number, now: number, frameMs: number, turnLive: boolean): BargeInFire | undefined {
    const s = this.settings
    const loud = level >= s.rms
    if (!s.enabled || !turnLive || !this.trigger || this.turnAudioAt === 0) return undefined
    if (loud) {
      // Speech inside the echo guard is never counted, it cannot start a run.
      if (now - frameMs < this.guardFromAt + s.guardMs) return undefined
      if (this.runStart === 0 || now - this.lastLoudAt > s.gapMs + frameMs) {
        this.runStart = now - frameMs
        this.runPeak = 0
      }
      this.runPeak = Math.max(this.runPeak, level)
      this.lastLoudAt = now
      const speechMs = now - this.runStart
      if (speechMs < s.minSpeechMs) return undefined
      const trigger = this.takeTrigger()!
      return { speechMs, peakRms: this.runPeak, trigger }
    }
    if (this.runStart !== 0 && now - this.lastLoudAt > s.gapMs) {
      this.runStart = 0
    }
    return undefined
  }
}
