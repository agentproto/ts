/**
 * Reply hold: keeps the model's reply back until the semantic turn-end
 * estimator says the speaker really finished.
 *
 * The engine's VAD may end the turn early (after a short silence, the model
 * starts answering); the reply frames wait here, unheard. If the speaker goes
 * on, the held reply is dropped (the engine cancels it on the new speech); if
 * the estimator commits, the frames are released in order and the rest of the
 * reply passes straight through.
 *
 * Pure: no timer, no network, no clock of its own. The caller feeds events
 * with a timestamp and calls `tick()`; frames are opaque values, so any
 * provider's audio frame type works.
 */

/** The slice of the turn-end estimator the hold needs. `createSemanticTurnEnd`
 *  satisfies it; a structural stand-in is accepted (tests, other detectors). */
export interface ReplyHoldEstimator {
  /** A pause the speaker resumed after (learnt by the estimator). */
  noteResume?(pauseMs: number): void
  /** The committed turn, with whether it held a thinking pause. */
  noteTurnEnd?(paused: boolean): void
  /** Decide on the speaker's transcript and the measured silence. */
  verdict(input: { text?: string; silenceMs?: number }): { action: "wait" | "commit"; reason: string }
}

export interface ReplyHoldOptions {
  estimator: ReplyHoldEstimator
  /** Clock, injectable for tests. */
  now?: () => number
  /** A speaker frame this recent counts as "still speaking". */
  speechGraceMs?: number
  /** No transcript after this: decide on silence. */
  transcriptTimeoutMs?: number
  /** Never keep a reply back longer than this. */
  maxHoldMs?: number
  /** A pause shorter than this is not a thinking pause. */
  resumeMinMs?: number
  /** Longer is the end of a turn, not a pause inside one. */
  resumeMaxMs?: number
}

export interface ReplyHoldVerdictRecord {
  reason: string
  silenceMs: number
  heldMs: number
}

export interface ReplyHoldStats {
  /** Times frames started being held. */
  held: number
  /** Times a held reply was dropped because the speaker went on. */
  dropped: number
  /** Times a held reply was released on a commit. */
  released: number
  /** Pauses the speaker resumed after (thinking-pause lengths). */
  waits: number[]
  /** One record per released reply. */
  verdicts: ReplyHoldVerdictRecord[]
}

export interface ReplyHoldDecision<T> {
  frames: T[]
  verdict: { action: "commit"; reason: string }
}

export interface ReplyHold<T = unknown> {
  readonly stats: ReplyHoldStats
  /** The speaker's audio: `speech` true when the frame is voiced. */
  onSpeakerFrame(speech: boolean, at?: number): void
  /** A final transcript of the speaker's speech. */
  onSpeakerTranscript(text: string, at?: number): void
  /** Keep the held reply back until `untilMs` (0 lifts it): a host may
   *  replace it with a follow-up question. The hold's own maximum still
   *  applies, and any new speech of the speaker lifts it. */
  defer(untilMs: number, at?: number): void
  /** The engine cancelled / interrupted the reply (the speaker barged in). */
  onInterrupt(): void
  /** A reply frame from the model. Returns the frames to play now. */
  push(frame: T, at?: number): T[]
  /** Decide whether to release. Returns the released frames and verdict on a
   *  commit, `null` while nothing is held or the verdict is wait. */
  tick(at?: number): ReplyHoldDecision<T> | null
  readonly holding: boolean
}

export function createReplyHold<T = unknown>({
  estimator,
  now = Date.now,
  speechGraceMs = 200, // a frame this recent counts as "still speaking"
  transcriptTimeoutMs = 4000, // no transcript after this: decide on silence
  maxHoldMs = 8000, // never keep a reply back longer than this
  resumeMinMs = 1000, // a pause shorter than this is not a thinking pause
  resumeMaxMs = 10000, // longer is the end of a turn, not a pause inside one
}: ReplyHoldOptions): ReplyHold<T> {
  let frames: T[] = []
  let open = false // the current reply was released: frames pass through
  let pendingSpeaker = false // the candidate spoke since the last released reply
  let lastSpeechAt = 0
  let text = "" // transcripts since the last released reply
  let textAt = 0
  let heldSince = 0
  let pausedThisTurn = false
  let deferUntil = 0 // an outside decision needs the reply kept back a little longer
  const stats: ReplyHoldStats = { held: 0, dropped: 0, released: 0, waits: [], verdicts: [] }

  const drop = () => {
    if (frames.length) stats.dropped++
    frames = []
    heldSince = 0
  }

  return {
    stats,
    onSpeakerFrame(speech: boolean, at = now()) {
      if (!speech) return
      const pause = at - lastSpeechAt
      if (pendingSpeaker && lastSpeechAt && pause >= resumeMinMs && pause <= resumeMaxMs) {
        // speech resumed after a thinking pause: the estimator learns its length
        estimator.noteResume?.(pause)
        stats.waits.push(pause)
        pausedThisTurn = true
      }
      pendingSpeaker = true
      open = false
      lastSpeechAt = at
      deferUntil = 0
      if (frames.length) drop() // the speaker went on: the held reply is moot
    },
    onSpeakerTranscript(t: string, at = now()) {
      const clean = String(t ?? "").trim()
      if (!clean) return
      text = text ? `${text} ${clean}` : clean
      textAt = at
    },
    defer(untilMs: number, at = now()) {
      deferUntil = untilMs > at ? untilMs : 0
    },
    onInterrupt() {
      open = false
      deferUntil = 0
      drop()
    },
    push(frame: T, at = now()) {
      if (open || !pendingSpeaker) return [frame]
      if (!frames.length) {
        heldSince = at
        stats.held++
      }
      frames.push(frame)
      return []
    },
    tick(at = now()) {
      if (!frames.length) return null
      if (at - lastSpeechAt <= speechGraceMs) return null
      const silenceMs = at - lastSpeechAt
      const haveText = textAt >= lastSpeechAt
      if (at < deferUntil && at - heldSince < maxHoldMs) return null
      let verdict: { action: "wait" | "commit"; reason: string }
      if (!haveText && at - heldSince < transcriptTimeoutMs && silenceMs < transcriptTimeoutMs)
        return null // the transcript of the last words is still on its way
      if (at - heldSince >= maxHoldMs) verdict = { action: "commit", reason: "max-hold" }
      else verdict = estimator.verdict({ text: haveText ? text : "", silenceMs })
      if (verdict.action !== "commit") return null
      const out = frames
      frames = []
      open = true
      deferUntil = 0
      pendingSpeaker = false
      text = ""
      estimator.noteTurnEnd?.(pausedThisTurn)
      pausedThisTurn = false
      stats.released++
      stats.verdicts.push({ reason: verdict.reason, silenceMs, heldMs: at - heldSince })
      return { frames: out, verdict: verdict as { action: "commit"; reason: string } }
    },
    get holding() {
      return frames.length > 0
    },
  }
}
