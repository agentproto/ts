/**
 * Played-text estimate for one reply turn (TTS alignment).
 *
 * The cascade knows the text it sent to TTS and the audio each piece produced,
 * and the host's playback view says how much of that audio is still queued.
 * From those it works out which prefix of the reply the caller had heard when
 * a barge-in or a manual interrupt cut the turn.
 *
 * Per-sentence TTS is exact up to the sentence: each sentence carries the
 * audio it produced, so whole sentences are counted whole and the one being
 * played is cut in proportion. A continuous stream does not say which text
 * an audio chunk belongs to, so its audio is converted to text with a speech
 * rate, deliberately slow so the estimate falls short of the truth rather
 * than claiming text the caller did not hear.
 */

export interface TtsAlignmentOptions {
  /** Speech rate used to turn continuous-stream audio into text. */
  charsPerSecond: number
}

export interface InterruptSplit {
  heardText: string
  unheardText: string
}

type Segment =
  | { kind: "stream"; ms: number }
  | { kind: "sentence"; text: string; ms: number; complete: boolean }

const isSpace = (c: string | undefined) => c !== undefined && /\s/.test(c)

export class TtsAlignment {
  private readonly cps: number
  private readonly segments: Segment[] = []
  private turnText = ""
  private total = 0

  constructor(opts: TtsAlignmentOptions) {
    this.cps = opts.charsPerSecond
  }

  /** Text handed to the TTS stage for this turn, in order. */
  text(delta: string): void {
    this.turnText += delta
  }

  /** A sentence starts its own TTS request; its audio follows. */
  beginSentence(sentence: string): void {
    this.segments.push({ kind: "sentence", text: sentence, ms: 0, complete: false })
  }

  /** The sentence's TTS request ended: its audio duration is final. */
  endSentence(): void {
    const s = this.lastSentence()
    if (s) s.complete = true
  }

  /** Audio (ms) the open sentence request produced. */
  addAudio(ms: number): void {
    if (!(ms > 0)) return
    const s = this.lastSentence()
    if (!s) return
    s.ms += ms
    this.total += ms
  }

  /** Audio (ms) the continuous stream produced. */
  addStreamAudio(ms: number): void {
    if (!(ms > 0)) return
    const last = this.segments[this.segments.length - 1]
    if (last?.kind === "stream") last.ms += ms
    else this.segments.push({ kind: "stream", ms })
    this.total += ms
  }

  /** Audio (ms) handed to the client during this turn. */
  deliveredMs(): number {
    return this.total
  }

  /** Split the turn text at the point `playedMs` of audio had played. */
  split(playedMs: number): InterruptSplit {
    const text = this.turnText
    let cursor = 0
    let remaining = playedMs
    let partial = false
    for (const seg of this.segments) {
      if (!(remaining > 0)) break
      if (seg.kind === "stream") {
        const used = Math.min(remaining, seg.ms)
        cursor = Math.min(text.length, cursor + Math.floor((used / 1000) * this.cps))
        remaining -= used
        if (used < seg.ms) {
          partial = true
          break
        }
        continue
      }
      const found = text.indexOf(seg.text, cursor)
      const start = found >= 0 ? found : cursor
      const len = seg.text.length
      if (seg.complete && remaining >= seg.ms) {
        cursor = Math.min(text.length, start + len)
        remaining -= seg.ms
        continue
      }
      const chars = seg.complete
        ? Math.floor((len * remaining) / seg.ms)
        : Math.min(len, Math.floor((remaining / 1000) * this.cps))
      cursor = Math.min(text.length, start + chars)
      partial = true
      break
    }
    if (partial) cursor = snapToWord(text, cursor)
    return { heardText: text.slice(0, cursor), unheardText: text.slice(cursor) }
  }

  private lastSentence(): Extract<Segment, { kind: "sentence" }> | undefined {
    for (let i = this.segments.length - 1; i >= 0; i--) {
      const s = this.segments[i]
      if (s?.kind === "sentence") return s
    }
    return undefined
  }
}

/** Never report half a word as heard; drop trailing spaces from the heard side. */
function snapToWord(text: string, cut: number): number {
  let c = cut
  if (c > 0 && c < text.length && !isSpace(text[c - 1]) && !isSpace(text[c])) {
    while (c > 0 && !isSpace(text[c - 1])) c--
  }
  while (c > 0 && isSpace(text[c - 1])) c--
  return c
}
