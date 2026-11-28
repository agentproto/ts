/**
 * Transcript processor, streaming half: which audio of the utterance reached
 * the streaming STT, and whether its final can serve the turn.
 *
 * Audio is pushed only for an utterance the local VAD has opened (so TTS echo
 * during a reply is never streamed). A deferred utterance stops being pushed
 * after its VAD end, so a long reply does not stream minutes of silence; the
 * caller speaking again resumes it, so only silence is ever held back. When
 * some speech never reached the stream (socket dropped, leading noise trimmed
 * after it was streamed) the stream is flushed and the PCM buffer is
 * transcribed by file STT instead.
 */
import type { SttSession } from "./stt-session.js"

/**
 * Why an utterance was transcribed by the file fallback: no streaming session
 * configured (`disabled`), session not ready when the utterance started or
 * ended (`not_ready`), part of the speech never reached the stream or the
 * stream heard audio the buffer no longer has so its final was discarded
 * (`dirty`), no final in time or the socket dropped (`timeout`), the stream
 * answered with blank text (`empty`).
 */
export type FileReason = "disabled" | "not_ready" | "dirty" | "timeout" | "empty"
export type DirtyCause = "trimmed_speech" | "socket_dropped"

export interface StreamFinal {
  final: Promise<string | null> | null
  why: FileReason | null
  dirtyCause: DirtyCause | null
}

export class SttStreamState {
  open = false
  private muted = false
  /** Quiet samples held back since the stream was muted. */
  private mutedSamples = 0
  private dirty = false
  private dirtyCause: DirtyCause | null = null
  private pendingFinal: Promise<string | null> | null = null
  /** Why the final requested at the VAD end was not taken (file STT will serve). */
  private pendingWhy: FileReason | null = null

  constructor(
    private readonly stream: SttSession | undefined,
    private readonly finalTimeoutMs: number,
    private readonly preRollSamples: number
  ) {}

  markDirty(cause: DirtyCause): void {
    this.dirty = true
    this.dirtyCause ??= cause
  }

  /** The first loud frame of an utterance opens the stream with the pre-roll. */
  startIfReady(starting: boolean, buffered: Int16Array[]): void {
    if (starting && this.stream?.isReady() && !this.open) {
      for (const chunk of buffered) this.stream.pushAudio(chunk)
      this.open = true
    }
  }

  /**
   * The caller speaks again after the VAD end of an utterance deferred behind
   * a turn: resume streaming with the end of the held-back silence as
   * pre-roll. Only silence was skipped, which does not change the transcript,
   * so the stream still matches the buffer and serves the turn.
   */
  resumeIfMuted(loud: boolean, tail: (samples: number) => Int16Array[]): void {
    if (loud && this.muted) {
      this.muted = false
      if (this.open && this.stream?.isReady()) {
        for (const chunk of tail(Math.min(this.mutedSamples, this.preRollSamples))) {
          this.stream.pushAudio(chunk)
        }
      }
      this.mutedSamples = 0
    }
  }

  /** One inbound frame, after it joined the buffer. */
  feed(pcm: Int16Array): void {
    if (this.open && this.stream) {
      if (this.muted) {
        // A drop while held back loses what the stream heard of the utterance.
        if (!this.stream.isReady()) this.markDirty("socket_dropped")
        this.mutedSamples += pcm.length
      } else if (this.stream.isReady()) {
        this.stream.pushAudio(pcm)
      } else {
        this.markDirty("socket_dropped")
      }
    }
  }

  /** The VAD ended a deferred utterance: hold back its trailing silence. */
  holdBack(): void {
    this.muted = true
  }

  /** A blip was forgotten: flush the stream so the echo cannot leak on. */
  discardBlip(): void {
    if (this.open) {
      if (this.stream?.isReady()) this.stream.discard()
      this.open = false
      this.muted = false
      this.mutedSamples = 0
      this.dirty = false
      this.dirtyCause = null
    }
  }

  /** Leading noise was trimmed: a loud chunk the stream already heard dirties it. */
  trimmed(loudChunk: boolean): void {
    if (this.open && loudChunk) this.markDirty("trimmed_speech")
  }

  /** At the VAD end with no turn running: request the final now. */
  commitEarly(): void {
    const early = this.take()
    this.pendingFinal = early.final
    this.pendingWhy = early.final ? null : early.why
    if (early.dirtyCause) this.dirtyCause = early.dirtyCause
  }

  // Final of the utterance being processed: the one requested at the VAD end,
  // or a commit now if the utterance was deferred behind a turn. Null (file STT)
  // when nothing was streamed or the streamed audio is incomplete.
  take(): StreamFinal {
    const inFlight = this.pendingFinal
    const earlyWhy = this.pendingWhy
    const open = this.open
    const dirty = this.dirty
    const dirtyCause = this.dirtyCause
    this.pendingFinal = null
    this.pendingWhy = null
    this.open = false
    this.muted = false
    this.mutedSamples = 0
    this.dirty = false
    this.dirtyCause = null
    if (inFlight) return { final: inFlight, why: null, dirtyCause: null }
    if (earlyWhy) return { final: null, why: earlyWhy, dirtyCause }
    if (!this.stream) return { final: null, why: "disabled", dirtyCause: null }
    if (!open) return { final: null, why: "not_ready", dirtyCause: null }
    if (dirty || !this.stream.isReady()) {
      if (this.stream.isReady()) this.stream.discard()
      return {
        final: null,
        why: dirty ? "dirty" : "not_ready",
        dirtyCause: dirty ? dirtyCause : null,
      }
    }
    return {
      final: this.stream.commit(this.finalTimeoutMs),
      why: null,
      dirtyCause: null,
    }
  }

  close(): void {
    this.open = false
    this.muted = false
    this.mutedSamples = 0
    this.pendingFinal = null
    this.pendingWhy = null
    this.stream?.close()
  }
}
