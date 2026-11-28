/**
 * Audio-in processor: the caller's PCM, cut into utterances.
 *
 * Holds the inbound frames of the utterance being captured and the facts the
 * silence VAD needs (speech so far, quiet tail, last loud instant). It decides
 * nothing about turns: the pipeline reads it and acts.
 */

export function rms(pcm: Int16Array): number {
  if (pcm.length === 0) return 0
  let sum = 0
  for (let i = 0; i < pcm.length; i++) {
    const v = pcm[i]!
    sum += v * v
  }
  return Math.sqrt(sum / pcm.length)
}

export interface UtteranceBufferOptions {
  sampleRate: number
  /** Silence that ends an utterance; the buffer keeps no more than this of it. */
  silenceEndMs: number
  /** Samples of silence kept before the first loud frame. */
  preRollSamples: number
}

export class UtteranceBuffer {
  chunks: Int16Array[] = []
  samples = 0
  speechSamples = 0
  /** Quiet samples received since the last loud frame (tail of the buffer). */
  quietTailSamples = 0
  lastLoudAt = 0
  /** Wall-clock instant the captured speech started, for the VAD log. */
  speechStartAt = 0

  constructor(private readonly o: UtteranceBufferOptions) {}

  append(pcm: Int16Array): void {
    this.chunks.push(pcm)
    this.samples += pcm.length
  }

  /** A loud frame: speech goes on (or starts, stamped `startAt`). */
  markLoud(now: number, frameLength: number, startAt: number): void {
    this.lastLoudAt = now
    this.quietTailSamples = 0
    if (this.speechSamples === 0) this.speechStartAt = startAt
    this.speechSamples += frameLength
  }

  markQuiet(frameLength: number): void {
    this.quietTailSamples += frameLength
  }

  /** Forget the speech that was never one (blip), keep the pre-roll. */
  forgetSpeech(): void {
    this.speechSamples = 0
    this.speechStartAt = 0
    this.trimLeadingSilence()
  }

  /** Take the utterance out: PCM minus the silence beyond the VAD end. */
  drain(): Int16Array {
    // A deferred utterance keeps collecting quiet frames until its turn gets
    // its turn: only the end-of-speech silence is worth sending.
    let excess =
      this.quietTailSamples - Math.floor((this.o.silenceEndMs * this.o.sampleRate) / 1000)
    while (excess > 0 && this.chunks.length > 0) {
      const last = this.chunks[this.chunks.length - 1]!
      if (last.length <= excess) {
        this.chunks.pop()
        this.samples -= last.length
        excess -= last.length
      } else {
        this.chunks[this.chunks.length - 1] = last.subarray(0, last.length - excess)
        this.samples -= excess
        excess = 0
      }
    }
    this.quietTailSamples = 0
    const out = new Int16Array(this.samples)
    let off = 0
    for (const chunk of this.chunks) {
      out.set(chunk, off)
      off += chunk.length
    }
    this.chunks = []
    this.samples = 0
    this.speechSamples = 0
    this.speechStartAt = 0
    return out
  }

  // Before the first loud frame only the last `preRollSamples` are worth
  // keeping: the silence that piles up while the assistant speaks or the caller
  // listens would otherwise be uploaded to file STT for nothing.
  trimLeadingSilence(): void {
    if (this.chunks.length === 0) return
    while (
      this.samples - this.chunks[0]!.length >= this.o.preRollSamples &&
      this.chunks.length > 1
    ) {
      this.samples -= this.chunks.shift()!.length
    }
  }

  /** The last `samples` of the buffer, oldest first (held-back silence). */
  tail(samples: number): Int16Array[] {
    const tail: Int16Array[] = []
    for (let i = this.chunks.length - 1; i >= 0 && samples > 0; i--) {
      const chunk = this.chunks[i]!
      const part = chunk.length <= samples ? chunk : chunk.subarray(chunk.length - samples)
      tail.unshift(part)
      samples -= part.length
    }
    return tail
  }

  /**
   * Drop leading chunks while at least `keep` samples remain after the drop,
   * calling `onDropped` for each one (never the last chunk).
   */
  dropLeading(keep: number, onDropped: (chunk: Int16Array) => void): void {
    while (this.chunks.length > 1 && this.samples - this.chunks[0]!.length >= keep) {
      const dropped = this.chunks.shift()!
      this.samples -= dropped.length
      onDropped(dropped)
    }
  }

  clear(): void {
    this.chunks = []
    this.samples = 0
  }
}
