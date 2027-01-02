/**
 * PCM16 even-chunk alignment.
 *
 * PCM16 is 2 bytes per sample: every chunk a vendor hands out MUST be
 * even-aligned, or the client's `Int16Array` decode silently drops the
 * trailing byte. Vendors do not promise it, so the kit does: an aligner
 * keeps the odd tail of one chunk and merges it into the next, so no byte
 * is lost and no half-sample ever reaches the caller.
 */
export class Pcm16ChunkAligner {
  private tail: Uint8Array | null = null

  /**
   * Hand one raw chunk in, get the even-aligned part out. The returned view
   * is valid until the next call; it is empty when the chunk was a single
   * dangling byte.
   */
  push(chunk: Uint8Array): Uint8Array {
    if (chunk.byteLength === 0) return chunk
    const merged = this.tail ? concat(this.tail, chunk) : chunk
    const evenLength = merged.byteLength - (merged.byteLength % 2)
    this.tail =
      evenLength < merged.byteLength ? merged.subarray(evenLength) : null
    return merged.subarray(0, evenLength)
  }

  /**
   * End of stream: what is left can only be 0 or 1 byte — a dangling
   * half-sample that is never emitted. Returns the empty view when there
   * is nothing aligned left.
   */
  flush(): Uint8Array {
    const rest = this.tail
    this.tail = null
    if (!rest || rest.byteLength < 2) return new Uint8Array(0)
    return rest.subarray(0, rest.byteLength - (rest.byteLength % 2))
  }
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.byteLength + b.byteLength)
  out.set(a, 0)
  out.set(b, a.byteLength)
  return out
}

/** True when `bytes` can be decoded as PCM16 without losing a byte. */
export function isEvenPcm16(bytes: Uint8Array): boolean {
  return bytes.byteLength % 2 === 0
}

/**
 * Wrap raw mono PCM16 in a minimal RIFF/WAVE container, so a caller that needs
 * a file (a player, a saved artifact) gets one from a provider that returns
 * bytes only. The provider packages carry their own copy of this; this one is
 * for hosts that receive `audio/pcm` from any provider.
 */
export function wavFromPcm16(pcm: Uint8Array, sampleRate: number): Uint8Array {
  const out = new Uint8Array(44 + pcm.byteLength)
  const view = new DataView(out.buffer)
  out.set([0x52, 0x49, 0x46, 0x46], 0) // "RIFF"
  view.setUint32(4, 36 + pcm.byteLength, true)
  out.set([0x57, 0x41, 0x56, 0x45], 8) // "WAVE"
  out.set([0x66, 0x6d, 0x74, 0x20], 12) // "fmt "
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, 1, true) // mono
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  out.set([0x64, 0x61, 0x74, 0x61], 36) // "data"
  view.setUint32(40, pcm.byteLength, true)
  out.set(pcm, 44)
  return out
}
