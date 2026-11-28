/** Pure PCM helpers shared by the browser client; no DOM, no Node. */

export function floatToPcm16(input: Float32Array): Int16Array {
  const out = new Int16Array(input.length)
  for (let i = 0; i < input.length; i++) {
    const s = Math.max(-1, Math.min(1, input[i]!))
    out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff)
  }
  return out
}

export function pcm16ToFloat(input: Int16Array): Float32Array {
  const out = new Float32Array(input.length)
  for (let i = 0; i < input.length; i++) out[i] = input[i]! / 0x8000
  return out
}

/** Duration of `bytes` of PCM16 mono at `sampleRate`, in ms. */
export function pcm16Ms(bytes: number, sampleRate: number): number {
  return (bytes / 2 / sampleRate) * 1000
}

/**
 * Streaming linear-interpolation resampler. The state carried between calls
 * makes feeding a signal in chunks give the same samples as feeding it whole.
 */
export class LinearResampler {
  private readonly step: number
  private pos = 0
  private prev = 0
  constructor(
    readonly from: number,
    readonly to: number,
  ) {
    this.step = from / to
  }

  process(input: Float32Array): Float32Array {
    if (this.from === this.to) return input
    if (input.length === 0) return new Float32Array(0)
    const out: number[] = []
    let idx = this.pos
    while (true) {
      const i0 = Math.floor(idx)
      if (i0 + 1 >= input.length) break
      const a = i0 < 0 ? this.prev : input[i0]!
      const frac = idx - i0
      out.push(a + (input[i0 + 1]! - a) * frac)
      idx += this.step
    }
    this.pos = idx - input.length
    this.prev = input[input.length - 1]!
    return Float32Array.from(out)
  }
}
